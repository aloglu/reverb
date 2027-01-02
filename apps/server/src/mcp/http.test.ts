import { createECDH, createHash, randomBytes, randomUUID } from 'node:crypto';
import { generateRequestDetails } from 'web-push';
import { deliverNotifications, pushIdentity, scheduleReminders, type PushMessage } from '../services/notifications.js';
import { createBackup } from '../services/backup.js';
import { runCleanup } from '../services/cleanup.js';
import { DraftBoards } from '../services/draftBoard.js';
import { call } from './approvals.js';
import { connection } from './store.js';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultPolicy, DEFAULT_USER_PREFERENCES, stackColorKeys, type Activity } from '@reverb/shared';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import { openDatabase } from '../db/client.js';
import { eq } from 'drizzle-orm';
import { aiBoards, cards, users } from '../db/schema.js';
import { studyDayBounds } from '../services/studyPlan.js';
import { loadConfig } from '../env.js';
import { createApp } from '../index.js';
import type { OpenImage } from '../services/imageLinks.js';

const config = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000' });
const resource = config.origin + '/mcp';
const clientInfo = { name: 'Local test', version: '1.0' };
const protocolVersion = '2026-07-28';
const accept = 'application/json, text/event-stream';
const json = { 'content-type': 'application/json' };

const chatgpt = {
  client_id: 'https://chatgpt.com/oauth/client.json',
  client_name: 'ChatGPT',
  redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
  token_endpoint_auth_method: 'private_key_jwt',
  token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
  jwks_uri: 'https://chatgpt.com/oauth/jwks.json',
  grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
  response_types: ['code'],
};
async function setup(t: test.TestContext, doc: Record<string, unknown> = { ...chatgpt }, openImage?: OpenImage) {
  const client_id = String(doc.client_id);
  const redirect_uri = (doc.redirect_uris as string[])[0];
  const options = { loadMetadata: async () => ({ body: doc, maxAge: 0 }), openImage };
  const dataDir = mkdtempSync(join(tmpdir(), 'reverb-mcp-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let handle = openDatabase(join(dataDir, 'test.db'));
  t.after(() => handle.close());
  let app = createApp({ ...config, dataDir }, handle, options);
  const restart = () => {
    handle.close();
    handle = openDatabase(join(dataDir, 'test.db'));
    app = createApp({ ...config, dataDir }, handle, options);
  };
  async function account(id: string, role: 'admin' | 'member') {
    await handle.db.insert(users).values({
      id,
      displayName: id,
      role,
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: 1,
    });
    const session = await createSession(handle.db, config, id);
    const cookie = SESSION_COOKIE_NAME + '=' + session.rawToken;
    return async (method: string, url: string, body?: object, status = 200, extra: Record<string, string> = {}) => {
      const r = await app.request(url, {
        method,
        headers: { ...json, cookie, ...extra },
        body: body && JSON.stringify(body),
      });
      const value = (await r.json()) as any;
      assert.equal(r.status, status, method + ' ' + url + ' ' + JSON.stringify(value).slice(0, 200));
      return value;
    };
  }
  const web = await account('owner', 'admin'),
    other = await account('other', 'member');
  assert.equal((await app.request('/mcp')).status, 404);
  await web('PATCH', '/api/connections/admin', { enabled: true });
  assert.equal((await app.request('/mcp')).status, 401);
  assert.equal((await app.request('/mcp', { headers: { origin: 'https://elsewhere.test' } })).status, 403);
  const stackId = (await web('POST', '/api/stacks', { name: 'Visible' }, 201)).id;
  const hidden = (await web('POST', '/api/stacks', { name: 'Hidden' }, 201)).id;
  const code_verifier = randomBytes(32).toString('base64url');
  const code_challenge = createHash('sha256').update(code_verifier).digest('base64url');
  const params = {
    client_id,
    redirect_uri,
    resource,
    state: 'one',
    code_challenge,
    code_challenge_method: 'S256',
    response_type: 'code',
  };
  const authorize = (extra = {}) => app.request('/oauth/authorize?' + new URLSearchParams({ ...params, ...extra }));
  assert.equal((await authorize({ redirect_uri: 'https://invalid.test' })).status, 400);
  const r = await authorize();
  assert.equal(r.status, 302);
  const consent = new URL(r.headers.get('location')!, config.origin);
  assert.equal(consent.pathname, '/connect');
  const key = consent.searchParams.get('authorize');
  assert.ok(key);
  const policy = { ...defaultPolicy, revision: 1 };
  await web('GET', '/api/connections/consent/' + key);
  await other('POST', '/api/connections/consent/' + key, { allow: false }, 403);
  const { redirect } = await web('POST', '/api/connections/consent/' + key, { allow: true, revision: policy.revision });
  const result = new URL(redirect);
  assert.equal(result.searchParams.get('state'), 'one');
  assert.equal(result.searchParams.get('iss'), config.origin);
  const code = result.searchParams.get('code')!;
  const token = async (fields: Record<string, string>, status = 200) => {
    const r = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ resource, client_id, ...fields }).toString(),
    });
    const body = (await r.json()) as any;
    assert.equal(r.status, status, body.error);
    return body;
  };
  const request = { code, redirect_uri, code_verifier, grant_type: 'authorization_code' };
  const auth = await token(request);
  assert.ok(auth.access_token);
  const headers = { authorization: 'Bearer ' + auth.access_token, accept, ...json };
  async function rpc(method: string, params: Record<string, unknown> = {}, capabilities: object = {}) {
    const meta = {
      'io.modelcontextprotocol/clientInfo': clientInfo,
      'io.modelcontextprotocol/protocolVersion': protocolVersion,
      'io.modelcontextprotocol/clientCapabilities': capabilities,
    };
    const r = await app.request('/mcp', {
      method: 'POST',
      headers: {
        ...headers,
        'mcp-method': method,
        'mcp-protocol-version': protocolVersion,
        ...(params.name ? { 'mcp-name': String(params.name) } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }),
    });
    const data = (await r.json()) as any;
    assert.equal(r.status, 200, JSON.stringify(data).slice(0, 300));
    return data;
  }
  async function tool(name: string, args: object = {}, error = false) {
    const data = await rpc('tools/call', { name, arguments: args });
    assert.ok(data.result, JSON.stringify(data).slice(0, 250));
    assert.equal(!!data.result.isError, error, JSON.stringify(data).slice(0, 250));
    return data.result.structuredContent;
  }
  const conn = (await web('GET', '/api/connections')).connections[0].id;
  return {
    app,
    dataDir,
    web,
    other,
    handle,
    conn,
    policy,
    rpc,
    tool,
    headers,
    stackId,
    hidden,
    auth,
    token,
    request,
    authorize,
    restart,
  };
}

test('discovery and consent, stateless HTTP, refresh rotation and revocation', async (t) => {
  const { app, rpc, tool, token, auth, headers, handle } = await setup(t);
  const discovery = await app.request('/.well-known/oauth-protected-resource/mcp');
  assert.equal(((await discovery.json()) as any).resource, resource);
  assert.ok((await rpc('server/discover')).result);
  const list = await rpc('tools/list');
  assert.ok(list.result.tools.length > 25);
  assert.equal((await tool('list_stacks')).stacks.length, 2);
  const r = await app.request('/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo },
    }),
  });
  assert.equal(r.status, 400);
  assert.equal(r.headers.has('mcp-session-id'), false);
  const server = (await (await app.request('/.well-known/oauth-authorization-server')).json()) as any;
  assert.equal(server.client_id_metadata_document_supported, true);
  assert.equal(server.registration_endpoint, undefined);
  assert.equal((await app.request('/oauth/register', { method: 'POST' })).status, 404);
  const refresh = { grant_type: 'refresh_token', refresh_token: auth.refresh_token };
  const next = await token(refresh);
  assert.notEqual(next.refresh_token, auth.refresh_token);
  // A reply that got lost: the same token works again for 30 seconds, and the retry does not extend that.
  const usedAt = () =>
    handle.sqlite.prepare("SELECT json_extract(value,'$.usedAt') t FROM mcp_records WHERE kind='used'").get()!.t;
  const first = usedAt();
  const again = await token(refresh);
  assert.equal(usedAt(), first);
  for (const access of [next.access_token, again.access_token])
    assert.equal((await app.request('/mcp', { headers: { ...headers, authorization: 'Bearer ' + access } })).status, 405);
  handle.sqlite.exec("UPDATE mcp_records SET value=json_set(value,'$.usedAt',json_extract(value,'$.usedAt')-30000) WHERE kind='used'");
  await token(refresh, 400);
  assert.equal((await app.request('/mcp', { headers })).status, 401);
});

test('code-only clients do not receive refresh tokens and can omit redirect_uri on exchange', async (t) => {
  const { web, authorize, request, auth, token } = await setup(t, { ...chatgpt, grant_types: ['authorization_code'] });
  assert.equal(auth.refresh_token, undefined);
  const grant = async () => {
    const id = new URL((await authorize()).headers.get('location')!, config.origin).searchParams.get('authorize');
    const path = '/api/connections/consent/' + id;
    await web('GET', path);
    const { redirect } = await web('POST', path, { allow: true, revision: 1 });
    return new URL(redirect).searchParams.get('code')!;
  };
  const { code_verifier, grant_type } = request;
  assert.ok((await token({ code: await grant(), code_verifier, grant_type })).access_token);
  await token({ ...request, code: await grant(), redirect_uri: 'https://other.example/cb' }, 400);
  await token({ ...request, code: await grant(), code_verifier: randomBytes(32).toString('base64url') }, 400);
});

test('a repeated code invalidates its grant, and revocation also stops refresh', async (t) => {
  const { token, request, auth, app, headers } = await setup(t);
  await token(request, 400);
  assert.equal((await app.request('/mcp', { headers })).status, 401);
  await token({ grant_type: 'refresh_token', refresh_token: auth.refresh_token }, 400);
  const second = await setup(t);
  const r = await second.app.request('/oauth/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: chatgpt.client_id, token: second.auth.access_token }),
  });
  assert.equal(r.status, 200);
  await second.token({ grant_type: 'refresh_token', refresh_token: second.auth.refresh_token }, 400);
});

test('stateless HTTP requires matching request metadata', async (t) => {
  const { app, headers } = await setup(t);
  const meta = {
    'io.modelcontextprotocol/clientInfo': clientInfo,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/protocolVersion': protocolVersion,
  };
  for (const change of [
    { 'mcp-method': 'server/discover' },
    { 'mcp-protocol-version': '2025-11-25' },
    { 'mcp-name': 'get_card' },
  ]) {
    const r = await app.request('/mcp', {
      method: 'POST',
      headers: {
        ...headers,
        'mcp-method': 'tools/call',
        'mcp-protocol-version': protocolVersion,
        'mcp-name': 'list_stacks',
        ...change,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { _meta: meta, name: 'list_stacks', arguments: {} },
      }),
    });
    assert.equal(r.status, 400);
    assert.ok(((await r.json()) as any).error);
  }
  assert.equal((await app.request('/mcp', { headers })).status, 405);
  const challenge = await app.request('/mcp', { headers: { authorization: 'Bearer expired' } });
  assert.match(challenge.headers.get('www-authenticate')!, /error="invalid_token"/);
});

test('scoped drafts, web approval, retry, stale preview and safe undo', async (t) => {
  const { tool, web, other, hidden, stackId } = await setup(t);
  await tool('get_stack', { stackId: hidden });
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Original' }, 201);
  const args = { requestId: randomUUID(), cards: [{ id, front: 'Question', back: 'Answer' }] };
  const first = await tool('edit_cards', args);
  assert.equal(first.status, 'pending');
  assert.deepEqual(await tool('edit_cards', args), first);
  await other('POST', '/api/approvals/' + first.approvalId, { allow: true }, 409);
  await web('POST', '/api/approvals/' + first.approvalId, { allow: true });
  await web('POST', '/api/approvals/' + first.approvalId, { allow: true }, 409);
  const complete = await tool('get_request_status', { approvalId: first.approvalId });
  assert.deepEqual(await tool('edit_cards', args), complete);
  await tool('edit_cards', { ...args, cards: [{ id, front: 'different' }] }, true);
  const cardId = id;
  assert.equal(complete.updated, 1);
  const edit = await tool('edit_cards', { requestId: randomUUID(), cards: [{ id: cardId, back: 'new' }] });
  await web('PATCH', '/api/cards/' + cardId, { front: 'Changed' });
  await web('POST', '/api/approvals/' + edit.approvalId, { allow: true }, 409);
  await web('POST', '/api/approvals/' + complete.activityId + '/undo', {}, 409);
  const drafts = await tool('submit_drafts', { requestId: randomUUID(), stackId, drafts: [{ front: 'A', back: 'B' }] });
  assert.equal(drafts.reviewUrl, config.origin + '/drafts/' + drafts.batchId);
  assert.equal((await web('GET', '/api/library/drafts')).batches[0].id, drafts.batchId);
  assert.equal((await other('GET', '/api/library/drafts')).batches.length, 0);
});

test('empty elicitation supports forms and an exact retry cannot repeat a change', async (t) => {
  const { rpc, web, stackId } = await setup(t);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Once' }, 201);
  const params = { name: 'trash_cards', arguments: { cardIds: [id], requestId: randomUUID() } };
  const submit = async (inputResponses?: object) =>
    (await rpc('tools/call', { ...params, inputResponses }, { elicitation: {} })).result;
  const [key] = Object.keys((await submit()).inputRequests);
  await web('GET', '/api/approvals/' + key, undefined, 404);
  const accept = { [key]: { action: 'accept', content: { approval: 'once' } } };
  const first = await submit(accept);
  assert.equal(first.structuredContent.updated, 1);
  assert.deepEqual(await submit(accept), first);
  assert.equal((await submit({ [key]: { action: 'decline' } })).isError, true);
  assert.equal((await web('GET', '/api/history')).activity.filter((a: Activity) => a.connectionId).length, 1);
});

test('the linked preview is private and a change to the stack invalidates it', async (t) => {
  const { web, other, tool, stackId } = await setup(t);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'One', back: 'Two', hint: 'Three' }, 201);
  const pending = await tool('trash_cards', { requestId: randomUUID(), cardIds: [id] });
  assert.equal(pending.url, config.origin + '/approve?approval=' + pending.approvalId);
  assert.equal(pending.preview, undefined);
  const path = '/api/approvals/' + pending.approvalId;
  await other('GET', path, undefined, 404);
  const review = await web('GET', path);
  assert.equal(review.domain, 'chatgpt.com');
  assert.equal(review.userId, 'owner');
  assert.deepEqual(review.preview.cards, [{ stack: 'Visible', front: 'One', back: 'Two', hint: 'Three' }]);
  assert.equal(review.preview.retention, 30);
  assert.equal((await web('GET', '/api/approvals')).pending[0].preview, undefined);
  await web('POST', path, { allow: false });
  const stack = await tool('trash_stack', { requestId: randomUUID(), stackId });
  const target = '/api/approvals/' + stack.approvalId;
  assert.deepEqual((await web('GET', target)).preview.fronts, ['One']);
  await web('POST', '/api/cards', { stackId, front: 'New' }, 201);
  await web('GET', target, undefined, 409);
  await web('POST', target, { allow: true }, 409);
  assert.equal((await tool('search_cards', { stackId })).cards.length, 2);
});

test('undo restores the stack with a free name if its original name is taken', async (t) => {
  const { web, tool, stackId } = await setup(t);
  const { approvalId } = await tool('trash_stack', { requestId: randomUUID(), stackId });
  await web('POST', '/api/approvals/' + approvalId, { allow: true });
  const { activityId } = await tool('get_request_status', { approvalId });
  await web('POST', '/api/stacks', { name: 'Visible' }, 201);
  await web('POST', '/api/approvals/' + activityId + '/undo', {});
  assert.equal((await tool('get_stack', { stackId })).name, 'Visible (2)');
});

test('an hour of permission to pause does not grant permission to resume', async (t) => {
  const { web, tool, stackId } = await setup(t);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'One' }, 201);
  const change = (suspended: boolean) => tool('set_suspension', { requestId: randomUUID(), cardIds: [id], suspended });
  const pause = await change(true);
  await web('POST', '/api/approvals/' + pause.approvalId, { allow: true, hour: true });
  assert.equal((await change(false)).status, 'pending');
  assert.equal((await tool('get_card', { cardId: id })).suspended, true);
});

test('interactive approval is bound to the exact request, including the rating choice', async (t) => {
  const { rpc, tool, stackId, web, conn, policy } = await setup(t);
  const capabilities = { elicitation: { form: {} } };
  const form = async (name: string, args: object, reply?: object) => {
    const fields = { name, arguments: args, ...(reply ? { inputResponses: reply } : {}) };
    const data = await rpc('tools/call', fields, capabilities);
    if (reply) return data.result?.structuredContent;
    assert.ok(data.result?.inputRequests, JSON.stringify(data).slice(0, 600));
    return Object.keys(data.result.inputRequests)[0];
  };
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Original' }, 201);
  const change = { requestId: randomUUID(), cards: [{ id, front: 'Question', back: 'Answer' }] };
  const key = await form('edit_cards', change);
  const answer = { [key]: { action: 'accept', content: { approval: 'once' } } };
  assert.ok((await form('edit_cards', { ...change, cards: [{ id, front: 'Different' }] }, answer)).error);
  const result = await form('edit_cards', change, answer);
  assert.ok(result?.updated, JSON.stringify(result));
  const { sessionId } = await tool('start_study', { requestId: randomUUID(), stackId });
  const next = await tool('next_card', { requestId: randomUUID(), sessionId });
  assert.equal(next.question, 'Question');
  assert.equal(next.expected, undefined);
  assert.equal((await tool('reveal_answer', { requestId: randomUUID(), sessionId })).expected, 'Answer');
  const rate = { requestId: randomUUID(), sessionId, rating: 3 };
  const choice = await form('submit_rating', rate);
  const saved = await form('submit_rating', rate, {
    [choice]: { action: 'accept', content: { rating: 'Easy' } },
  });
  assert.ok(saved.reviewLogId, JSON.stringify(saved));
  assert.equal((await tool('get_review_history')).reviews[0].rating, 4);
  await web('POST', '/api/approvals/' + saved.activityId + '/undo', {});
  assert.equal((await tool('get_review_history')).reviews.length, 0);
  const request = await tool('edit_cards', { requestId: randomUUID(), cards: [{ id: next.cardId, front: 'Please' }] });
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, edit: 'off' } });
  await web('POST', '/api/approvals/' + request.approvalId, { allow: true }, 409);
});

test('other accounts stay outside counts, edits and media while all owned stacks are accessible', async (t) => {
  const { web, other, tool, rpc, hidden, stackId, policy, handle } = await setup(t);
  const rights = {
    ...policy.rights,
    edit: 'allow',
    move: 'allow',
    images: 'allow',
    manageDrafts: 'allow',
    presets: 'allow',
    undo: 'allow',
  } as const;
  await web('PATCH', '/api/connections/permissions', { ...policy, rights });
  const create = (stackId: string, front: string) =>
    web('POST', '/api/cards', { stackId, front, hint: 'Keep this', back: 'Answer' }, 201);
  const { id } = await create(stackId, 'Visible');
  const foreign = (await other('POST', '/api/stacks', { name: 'Private' }, 201)).id;
  const secret = (await other('POST', '/api/cards', { stackId: foreign, front: 'Private' }, 201)).id;
  await web('POST', '/api/study/review', { cardId: id, rating: 3 });
  await other('POST', '/api/study/review', { cardId: secret, rating: 4 });
  const stats = await tool('get_stats');
  assert.equal(stats.todayCount, 1);
  assert.equal(stats.maturity.total, 1);
  assert.deepEqual(stats.scope.sort(), [stackId, hidden].sort());
  const requestId = randomUUID();
  await tool(
    'edit_cards',
    {
      requestId,
      cards: [
        { id, front: 'bad' },
        { id: secret, front: 'worse' },
      ],
    },
    true,
  );
  assert.equal((await tool('get_card', { cardId: id })).front, 'Visible');
  const changed = await tool('edit_cards', { requestId: randomUUID(), cards: [{ id, front: 'New front' }] });
  const edited = await tool('get_card', { cardId: id });
  assert.equal(edited.hint, 'Keep this');
  assert.equal(edited.back, 'Answer');
  await tool('undo_action', { requestId: randomUUID(), activityId: changed.activityId });
  assert.equal((await tool('get_card', { cardId: id })).front, 'Visible');
  await tool('move_cards', { requestId: randomUUID(), cardIds: [id], stackId: foreign }, true);
  const { presets } = await tool('list_presets');
  await tool('update_preset', { requestId: randomUUID(), presetId: presets[0].id, options: { newPerDay: 1 } });
  const own = await tool('create_preset', { requestId: randomUUID(), name: 'Mine' });
  await tool('set_stack_options', { requestId: randomUUID(), stackId, options: { presetId: own.id } });
  await tool('update_preset', { requestId: randomUUID(), presetId: own.id, options: { newPerDay: 3 } });
  const image = {
    cardId: id,
    side: 'front',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFgAI/ScL6OwAAAABJRU5ErkJggg==',
  };
  await tool('attach_image', { ...image, requestId: randomUUID(), data: 'YWJj' }, true);
  await tool('attach_image', { ...image, requestId: randomUUID() });
  const { batchId } = await tool('submit_drafts', { requestId: randomUUID(), stackId, drafts: [{ front: 'Picture' }] });
  const [draft] = (await tool('get_draft_batch', { batchId })).drafts;
  const revision = () =>
    Number(handle.sqlite.prepare('SELECT revision FROM ai_boards WHERE batch_id=?').get(batchId)?.revision);
  const before = revision();
  await tool('attach_image', { requestId: randomUUID(), batchId, draftId: draft.id, data: image.data, side: 'back' });
  assert.equal(revision(), before + 1);
  const picture = async () => {
    const { result } = await rpc('tools/call', { name: 'get_image', arguments: { cardId: id, side: 'front' } });
    assert.equal(result.structuredContent.data, undefined, 'not a second time as text');
    return result.content[0].data;
  };
  assert.equal(await picture(), image.data);
  await web('PATCH', '/api/cards/' + id, { stackId: hidden });
  await tool('get_image', { cardId: secret, side: 'front' }, true);
  assert.equal(await picture(), image.data);
  assert.equal((await tool('get_stats')).todayCount, 1);
  assert.equal((await tool('list_stacks')).stacks.length, 2);
});
test('free practice leaves the schedule intact and needs no rating permission', async (t) => {
  const { web, tool, handle, conn, policy, stackId } = await setup(t);
  await web('POST', '/api/cards', { front: 'A {{word}}', stackId }, 201);
  const card = () => handle.sqlite.prepare('select * from cards').get()!;
  const before = card();
  const options = { requestId: randomUUID(), stackId };
  const rights = { ...policy.rights, automatic: 'off', rate: 'off', undo: 'allow' };
  await web('PATCH', '/api/connections/permissions', { ...policy, rights });
  const { sessionId } = await tool('start_study', { ...options, mode: 'free', recall: 'type' });
  const next = await tool('next_card', { requestId: randomUUID(), sessionId });
  assert.ok(!next.question.includes('word'));
  const rating = { sessionId, rating: 3, requestId: randomUUID() };
  await tool('submit_rating', rating, true);
  assert.equal((await tool('reveal_answer', { requestId: randomUUID(), sessionId, answer: 'word' })).expected, 'word');
  const [a, b] = await Promise.all([tool('submit_rating', rating), tool('submit_rating', rating)]);
  assert.deepEqual(a, b);
  assert.deepEqual(before, card());
  assert.equal((await tool('get_review_history')).reviews.length, 1);
  await tool('undo_review', { sessionId, requestId: randomUUID() });
  assert.equal((await tool('get_review_history')).reviews.length, 0);
  await tool('end_study', { sessionId, requestId: randomUUID() });
  await tool('next_card', { sessionId, requestId: randomUUID() }, true);
  // Daily review changes the schedule. It says so at the start, before the learner answers a card.
  assert.match((await tool('start_study', { ...options, requestId: randomUUID() }, true)).error, /“Submit review ratings” is off/);
  await web('PATCH', '/api/connections/permissions', { rights: { ...rights, automatic: 'allow', rate: 'allow' }, revision: 2 });
  const daily = await tool('start_study', { ...options, requestId: randomUUID() });
  await tool('next_card', { sessionId: daily.sessionId, requestId: randomUUID() });
  await tool('reveal_answer', { sessionId: daily.sessionId, requestId: randomUUID() });
  await web('POST', '/api/study/review', { cardId: before.id, rating: 4 });
  await tool('submit_rating', { sessionId: daily.sessionId, requestId: randomUUID(), rating: 3 }, true);
  assert.equal(card().reps, 1);
});

test('only the permissions decide if the learner confirms a rating', async (t) => {
  const { rpc, web, stackId, policy } = await setup(t);
  for (let i = 0; i < 12; i++) await web('POST', '/api/cards', { front: 'Question ' + i, back: 'Answer', stackId }, 201);
  const call = async (name: string, args: object) =>
    (await rpc('tools/call', { name, arguments: { requestId: randomUUID(), ...args } }, { elicitation: { form: {} } })).result;
  const rate = async (options: object) => {
    const start = (await call('start_study', options)).structuredContent;
    const { sessionId } = start;
    await call('next_card', { sessionId });
    await call('reveal_answer', { sessionId });
    const result = await call('submit_rating', { sessionId, rating: 3 });
    assert.equal(!!result.inputRequests, start.confirmRatings);
    return result;
  };
  let { revision } = policy;
  for (const [rate_, automatic, confirm] of [
    ['allow', 'allow', false],
    ['allow', 'ask', true],
    ['allow', 'off', true],
    ['ask', 'allow', true],
    ['ask', 'off', true],
  ] as const) {
    const rights = { ...policy.rights, rate: rate_, automatic };
    ({ revision } = await web('PATCH', '/api/connections/permissions', { rights, revision }));
    // An assistant with an old tool list can still name a mode. It changes nothing.
    for (const old of [{}, { grading: 'assisted' }, { grading: 'automatic' }]) {
      assert.equal(!!(await rate(old)).inputRequests, confirm, JSON.stringify([rate_, automatic, old]));
      assert.ok((await rate({ ...old, mode: 'free' })).structuredContent.reviewLogId);
    }
  }
  const { params } = Object.values<any>((await rate({})).inputRequests)[0];
  assert.deepEqual(Object.keys(params.requestedSchema.properties), ['rating']);
  assert.deepEqual(params.requestedSchema.required, ['rating']);
  assert.equal(params.requestedSchema.properties.rating.default, 'Good');
  assert.match(params.message, /^Rate card · Question \d+ · Good\.\nReview .+:\nQuestion: Question \d+ ·\nAnswer: Answer$/);
  assert.doesNotMatch(params.message, /sessionId/);
});

test('accept once, decline, one-hour consent, expiry and member controls', async (t) => {
  const { tool, web, other, handle, headers, app, stackId } = await setup(t);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Original' }, 201);
  const change = (cardId = id) => ({ requestId: randomUUID(), cards: [{ id: cardId, front: 'Question' }] });
  const args = change();
  const ask = await tool('edit_cards', args);
  await web('POST', '/api/approvals/' + ask.approvalId, { allow: false });
  assert.equal((await tool('edit_cards', args)).status, 'declined');
  const grant = await tool('edit_cards', change());
  await web('POST', '/api/approvals/' + grant.approvalId, { allow: true, hour: true });
  assert.equal((await tool('edit_cards', change())).updated, 1);
  const otherStack = await tool('create_stack', { name: 'Another', requestId: randomUUID() });
  const otherCard = await web('POST', '/api/cards', { stackId: otherStack.id, front: 'Other' }, 201);
  assert.equal((await tool('edit_cards', change(otherCard.id))).status, 'pending');
  handle.sqlite.exec("UPDATE mcp_records SET expires_at=1 WHERE kind='temporary'");
  const expired = change();
  assert.equal((await tool('edit_cards', expired)).status, 'pending');
  handle.sqlite.exec("UPDATE mcp_records SET expires_at=1 WHERE kind='pending'");
  await tool('edit_cards', expired, true);
  await other('PATCH', '/api/connections/admin', { enabled: false }, 403);
  await web('PATCH', '/api/connections/admin', { enabled: false, userId: 'other' });
  assert.equal((await other('GET', '/api/connections')).allowed, false);
  await web('PATCH', '/api/connections/admin', { enabled: false });
  assert.equal((await app.request('/mcp', { headers })).status, 404);
  await web('PATCH', '/api/connections/admin', { enabled: true });
  assert.equal((await app.request('/mcp', { headers })).status, 401);
  assert.equal((await web('GET', '/api/connections')).connections.length, 0);
});

test('round trip CSV and JSON including the import preview, suspension and skipped rows', async (t) => {
  const { web, tool, stackId, conn, policy } = await setup(t);
  await web('PATCH', '/api/connections/permissions', {
    ...policy,
    rights: { ...policy.rights, create: 'allow', import: 'allow', export: 'allow' },
  });
  for (const format of ['json', 'csv']) {
    const content =
      format === 'json'
        ? '[{"front":"Question","back":"Q","suspended":true},{"front":""}]'
        : 'front,back,hint,cardType,suspended\nCapital,Paris,,basic,false';
    const file = { stackId, format, content };
    const preview = await tool('preview_import', file);
    await tool(
      'import_cards',
      { ...file, content: content + ' ', requestId: randomUUID(), previewId: preview.previewId },
      true,
    );
    const req = { ...file, requestId: randomUUID(), previewId: preview.previewId };
    const result = await tool('import_cards', req);
    assert.deepEqual(await tool('import_cards', req), result);
    assert.equal(result.imported, 1);
    assert.equal(result.skipped, format === 'json' ? 1 : 0);
    assert.equal(result.duplicates, 0);
    const twice = await tool('preview_import', file);
    assert.equal(twice.duplicates, 1);
    assert.deepEqual(twice.duplicateFronts, [format === 'json' ? 'Question' : 'Capital']);
    const again = await tool('import_cards', { ...file, requestId: randomUUID(), previewId: twice.previewId });
    assert.equal(again.imported, 0);
    assert.deepEqual(again.duplicateFronts, twice.duplicateFronts);
    const exported = await tool('export_stack', { stackId, format });
    assert.ok(exported.content.includes('Question'));
  }
  assert.equal((await tool('search_cards', { suspended: true })).cards.length, 1);
});

test('concurrent changes, partial publishing and replay', async (t) => {
  const { web, tool, other, stackId, hidden } = await setup(t);
  const { batchId } = await tool('submit_drafts', {
    requestId: randomUUID(),
    stackId,
    drafts: [{ front: 'Question' }, { front: 'Later' }],
  });
  const base = '/api/library/drafts/' + batchId;
  const [first, second] = (await web('GET', base)).drafts;
  const item = { itemId: first.id };
  await web('PATCH', base + '/items/' + first.id, { revision: 1, front: 'Edited' });
  await web('PATCH', base + '/items/' + second.id, { revision: 1, later: true });
  await web('PATCH', base + '/items/' + second.id, { revision: 1, front: 'stale' }, 409);
  await web('POST', '/api/cards/bulk', { stackId, cards: [{ front: 'stale' }], draftIds: [item.itemId] }, 409);
  await other('GET', '/api/library/drafts/' + batchId, undefined, 404);
  const path = '/api/library/drafts/' + batchId + '/add';
  const { revision } = await web('GET', '/api/library/drafts/' + batchId);
  const req = {
    revision,
    requestId: randomUUID(),
    stackId,
    newStackName: null,
    items: [{ id: item.itemId, revision: 2 }],
  };
  await web('POST', path, { ...req, revision: revision + 1 }, 409);
  const [a, b] = await Promise.all([web('POST', path, req), web('POST', path, req)]);
  assert.deepEqual(a, b);
  await web('POST', path, { ...req, stackId: hidden }, 409);
  const { drafts } = await web('GET', '/api/library/drafts/' + batchId);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].later, true);
  assert.equal((await web('GET', '/api/cards?stackId=' + stackId)).cards.length, 1);
});

test('a duplicate marked Later survives publishing, including batches flagged by an older server', async (t) => {
  const { web, tool, stackId, handle } = await setup(t);
  const { batchId } = await tool('submit_drafts', {
    requestId: randomUUID(),
    stackId,
    drafts: [{ front: 'Same', back: 'Keep me' }, { front: 'New' }],
  });
  const base = '/api/library/drafts/' + batchId;
  const {
    drafts: [later, add],
    revision,
  } = await web('GET', base);
  await web('PATCH', base + '/items/' + later.id, { revision: later.revision, later: true });
  await web('POST', '/api/cards', { stackId, front: 'Same', back: 'Different' }, 201);
  assert.equal((await web('GET', base)).drafts[0].off, false);
  handle.sqlite.prepare('UPDATE ai_drafts SET off=1, known_in=? WHERE id=?').run(stackId, later.id);
  await web('POST', base + '/add', {
    revision,
    requestId: randomUUID(),
    stackId,
    newStackName: null,
    items: [{ id: add.id, revision: add.revision }],
    excluded: [{ id: later.id, revision: later.revision + 1 }],
  });
  const { drafts } = await web('GET', base);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].back, 'Keep me');
  assert.equal(drafts[0].later, true);
  assert.equal(drafts[0].off, false);
});

test('MCP and Stats count the same reviews after moving, deleting and restoring cards', async (t) => {
  const { web, tool, stackId, hidden } = await setup(t);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Q', back: 'A' }, 201);
  await web('POST', '/api/study/review', { cardId: id, rating: 3 });
  async function checkTotals(expected: number) {
    const app = await web('GET', '/api/stats');
    const stats = await tool('get_stats');
    assert.equal(stats.todayCount, expected);
    for (const key of ['todayCount', 'streakDays', 'retentionAnswers', 'heatmap', 'maturity', 'stackHealth'])
      assert.deepEqual(stats[key], app[key], key);
    assert.equal((await tool('get_review_history')).reviews.length, expected);
  }
  await web('PATCH', '/api/cards/' + id, { stackId: hidden });
  assert.equal((await tool('get_stats', { stackId: hidden })).todayCount, 1);
  assert.equal((await tool('get_review_history', { stackId: hidden })).reviews[0].stackId, hidden);
  assert.equal((await tool('get_stats', { stackId })).todayCount, 0);
  const { trashId } = await web('DELETE', '/api/cards/' + id);
  await checkTotals(1);
  assert.equal((await tool('get_stats', { stackId })).todayCount, 1);
  assert.equal((await tool('get_review_history', { stackId })).reviews[0].cardId, null);
  await web('POST', '/api/library/trash/' + trashId + '/restore', {});
  await checkTotals(1);
  await web('DELETE', '/api/stacks/' + hidden);
  await web('DELETE', '/api/stacks/' + stackId);
  await checkTotals(1);
  await web('DELETE', '/api/stats/history');
  await checkTotals(0);
});

test('Trash restores the original schedule, never restores cleared history, and keeps independent expiries', async (t) => {
  const { web, other, handle, stackId, hidden } = await setup(t);
  const ids = (
    await web('POST', '/api/cards/bulk', { stackId, cards: [{ front: '1' }, { front: '2' }, { front: '3' }] }, 201)
  ).ids;
  await web('POST', '/api/study/review', { cardId: ids[0], rating: 4 });
  const row = () => handle.sqlite.prepare('select * from cards where id=?').get(ids[0])!;
  const before = row();
  const first = (await web('DELETE', '/api/cards/' + ids[0])).trashId;
  await web('POST', '/api/study/review', { cardId: ids[0], rating: 1 }, 404);
  const second = (await web('DELETE', '/api/stacks/' + stackId)).trashId;
  assert.equal((await web('GET', '/api/stats')).todayCount, 1);
  const restore = '/api/library/trash/' + first + '/restore';
  await other('POST', restore, {}, 404);
  await web('POST', restore, {}, 409);
  await web('DELETE', '/api/stats/history');
  await web('POST', restore, { stackId: hidden });
  assert.equal(row().due, before.due);
  assert.equal(row().reps, before.reps);
  assert.equal((await web('GET', '/api/stats')).todayCount, 0);
  const path = '/api/library/trash/' + second;
  await web('DELETE', path, undefined, 400);
  await web('DELETE', path, { ids: [ids[1]] }, 200, { 'X-Confirm-Delete': second });
  await web('POST', path + '/restore', { ids: [ids[2]], stackId: hidden });
  assert.equal((await web('GET', path)).count, 0);
  await web('POST', path + '/restore', {});
  assert.equal((await web('GET', '/api/cards?stackId=' + hidden)).cards.length, 2);
  assert.equal((await web('GET', '/api/cards?stackId=' + stackId)).cards.length, 0);
});

test('OAuth public clients use the declared methods, scope and exact resource', async (t) => {
  const doc: Record<string, unknown> = { ...chatgpt };
  const { token, auth, authorize } = await setup(t, doc);
  const refresh = { grant_type: 'refresh_token', refresh_token: auth.refresh_token };
  for (const field of ['client_secret', 'client_assertion', 'client_assertion_type'])
    assert.equal((await token({ ...refresh, [field]: '' }, 400)).error, 'invalid_client');
  assert.equal((await token({ ...refresh, resource: '' }, 400)).error, 'invalid_target');
  assert.equal((await authorize({ resource: 'https://elsewhere.test/mcp' })).status, 400);
  assert.equal((await authorize({ client_id: 'old-registration' })).status, 400);
  assert.equal((await authorize({ code_challenge_method: 'plain' })).status, 400);
  doc.token_endpoint_auth_methods_supported = ['private_key_jwt'];
  assert.equal((await authorize()).status, 400);
  assert.equal((await token(refresh, 400)).error, 'invalid_client');
  doc.token_endpoint_auth_methods_supported = ['none'];
  assert.equal((await authorize()).status, 400);
  delete doc.token_endpoint_auth_method;
  assert.equal((await authorize()).status, 302);
  delete doc.token_endpoint_auth_methods_supported;
  assert.equal((await authorize()).status, 302);
  doc.client_id = 'https://changed.example/client.json';
  assert.equal((await token(refresh, 400)).error, 'invalid_client');
  doc.client_id = chatgpt.client_id;
  assert.equal((await token(refresh, 400)).error, 'invalid_grant');
});

test('Claude public client and loopback port matching', async (t) => {
  const doc = {
    client_id: 'https://claude.ai/oauth/mcp-oauth-client-metadata',
    client_name: 'Claude',
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    redirect_uris: ['https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1/callback'],
  };
  const { authorize, tool } = await setup(t, doc);
  assert.equal((await tool('list_stacks')).total, 2);
  assert.equal((await authorize({ redirect_uri: 'http://127.0.0.1:51345/callback' })).status, 302);
  for (const redirect_uri of [
    'http://127.0.0.1:51345/else',
    'https://claude.ai:3000/api/mcp/auth_callback',
    'http://localhost:51345/callback',
  ])
    assert.equal((await authorize({ redirect_uri })).status, 400);
});

test('draft and stack health pages report stable totals and offsets', async (t) => {
  const { tool, web, policy } = await setup(t);
  await web('PATCH', '/api/connections/permissions', {
    ...policy,
    rights: { ...policy.rights, manageDrafts: 'allow' },
  });
  for (const front of ['A', 'B'])
    await tool('submit_drafts', { requestId: randomUUID(), newStackName: 'Batch ' + front, drafts: [{ front }] });
  for (const [name, field] of [
    ['list_draft_batches', 'batches'],
    ['get_stats', 'stackHealth'],
  ]) {
    const first = await tool(name, { limit: 1 });
    assert.equal(first.total, 2);
    assert.equal(first.nextOffset, 1);
    const second = await tool(name, { limit: 1, offset: first.nextOffset });
    assert.notDeepEqual(first[field], second[field]);
    assert.equal(second.nextOffset, null);
  }
});

test('a retry without form capability moves the pending decision to reverb', async (t) => {
  const { web, rpc, stackId } = await setup(t);
  const { id: cardId } = await web('POST', '/api/cards', { stackId, front: 'Original' }, 201);
  const params = {
    name: 'edit_cards',
    arguments: { requestId: randomUUID(), cards: [{ id: cardId, front: 'Question' }] },
  };
  const first = await rpc('tools/call', params, { elicitation: { form: {} } });
  const [id] = Object.keys(first.result.inputRequests);
  const next = await rpc('tools/call', params, { elicitation: { url: {} } });
  assert.equal(next.result.structuredContent.approvalId, id);
  assert.equal((await web('GET', '/api/approvals')).pending[0].id, id);
});

test('the 5,000-card import limit works and a large batch can be undone', async (t) => {
  const { web, tool, conn, policy, stackId, handle } = await setup(t);
  await web('PATCH', '/api/connections/permissions', {
    ...policy,
    rights: { ...policy.rights, create: 'allow', import: 'allow', undo: 'allow' },
  });
  const file = {
    stackId,
    format: 'json',
    content: JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ front: 'Question ' + i, back: 'Answer ' + i }))),
  };
  const { previewId } = await tool('preview_import', file);
  const started = performance.now();
  const result = await tool('import_cards', { ...file, previewId, requestId: randomUUID() });
  assert.equal(result.imported, 5000);
  const imported = performance.now();
  assert.equal((await tool('get_stats')).maturity.total, 5000);
  const queried = performance.now();
  await tool('undo_action', { activityId: result.activityId, requestId: randomUUID() });
  assert.equal((await tool('get_stack', { stackId })).count, 0);
  t.diagnostic(
    'Import ' +
      Math.round(imported - started) +
      ' ms, stats ' +
      Math.round(queried - imported) +
      ' ms, undo ' +
      Math.round(performance.now() - queried) +
      ' ms, pages ' +
      handle.sqlite.prepare('PRAGMA page_count').get()!.page_count,
  );
});

test('approved reads respect later moves', async (t) => {
  const { web, tool, hidden, stackId } = await setup(t);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Before' }, 201);
  const { approvalId } = await tool('export_stack', { stackId, format: 'csv' });
  await web('POST', '/api/approvals/' + approvalId, { allow: true });
  assert.match((await tool('get_request_status', { approvalId })).content, /Before/);
  await web('PATCH', '/api/cards/' + id, { stackId: hidden });
  await tool('get_request_status', { approvalId }, true);
});

test('permission changes apply to existing and future clients without changing another account', async (t) => {
  const { web, tool, stackId, other, policy, authorize, request, headers, token } = await setup(t);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Original' }, 201);
  const pending = await tool('edit_cards', { requestId: randomUUID(), cards: [{ id, front: 'Old request' }] });
  const url = '/api/connections/permissions';
  const ask = async () =>
    new URL((await authorize()).headers.get('location')!, config.origin).searchParams.get('authorize');
  const consent = '/api/connections/consent/' + (await ask());
  await web('GET', consent);
  const next = await web('PATCH', url, { ...policy, rights: { ...policy.rights, create: 'allow' } });
  await web('POST', consent, { allow: true, revision: 1 }, 409);
  await web('POST', '/api/approvals/' + pending.approvalId, { allow: true }, 409);
  await web('PATCH', url, policy, 409);
  assert.equal((await other('GET', '/api/connections')).policy.rights.create, 'off');
  const add = () => tool('create_cards', { stackId, requestId: randomUUID(), cards: [{ front: randomUUID() }] });
  assert.equal((await add()).ids.length, 1);
  assert.equal((await web('GET', consent)).policy.revision, next.revision);
  const { redirect } = await web('POST', consent, { allow: true, revision: next.revision });
  const second = await token({ ...request, code: new URL(redirect).searchParams.get('code')! });
  const first = headers.authorization;
  headers.authorization = 'Bearer ' + second.access_token;
  assert.equal((await add()).ids.length, 1);
  await web('PATCH', url, { ...policy, revision: next.revision });
  assert.equal((await add()).received, 1);
  headers.authorization = first;
  assert.equal((await add()).received, 1);
});

test('private text stays in reverb until read access is approved', async (t) => {
  const { rpc, web, conn, policy, stackId, tool } = await setup(t);
  const { id } = await web('POST', '/api/cards', { front: 'Private front', stackId }, 201);
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, library: 'ask' } });
  const response = await rpc(
    'tools/call',
    { name: 'edit_cards', arguments: { requestId: randomUUID(), cards: [{ id, back: 'After' }] } },
    { elicitation: { form: {} } },
  );
  assert.equal(response.result.structuredContent.status, 'pending');
  assert.doesNotMatch(JSON.stringify(response), /Private front/);
  const { approvalId } = await tool('search_cards', { stackId });
  await web('POST', '/api/approvals/' + approvalId, { allow: true });
  assert.equal((await tool('get_request_status', { approvalId })).cards.length, 1);
  await web('POST', '/api/cards', { front: 'New card', stackId }, 201);
  await tool('get_request_status', { approvalId }, true);
});

test('a rating that waits for the learner requires a choice and a later edit blocks undo', async (t) => {
  const { tool, web, stackId, policy, conn } = await setup(t);
  await web('PATCH', '/api/connections/permissions', {
    ...policy,
    rights: { ...policy.rights, rate: 'allow', undo: 'allow' },
  });
  const { id } = await web('POST', '/api/cards', { front: 'Q', back: 'A', stackId }, 201);
  const { sessionId } = await tool('start_study', { requestId: randomUUID(), stackId });
  const args = () => ({ sessionId, requestId: randomUUID() });
  await tool('next_card', args());
  await tool('reveal_answer', args());
  const { approvalId } = await tool('submit_rating', args());
  await web('POST', '/api/approvals/' + approvalId, { allow: true }, 400);
  await web('POST', '/api/approvals/' + approvalId, { allow: true, rating: 2 });
  const { activityId } = await tool('get_request_status', { approvalId });
  assert.equal((await tool('get_review_history')).reviews[0].rating, 2);
  await web('PATCH', '/api/cards/' + id, { front: 'Edited' });
  await tool('undo_review', args(), true);
  await web('POST', '/api/approvals/' + activityId + '/undo', {}, 409);
  await web('DELETE', '/api/stats/history');
  assert.equal((await web('GET', '/api/history')).activity.filter((a: Activity) => a.connectionId).length, 0);
  assert.equal((await tool('get_review_history')).reviews.length, 0);
});

test('History names the assistant, shows old and new text, and keeps its ratings in one line', async (t) => {
  const { web, tool, stackId, policy, handle } = await setup(t);
  const rights = Object.fromEntries(Object.keys(policy.rights).map((k) => [k, 'allow']));
  await web('PATCH', '/api/connections/permissions', { rights, revision: policy.revision });
  const call = (name: string, args: object) => tool(name, { requestId: randomUUID(), ...args });
  const { ids } = await call('create_cards', { stackId, cards: [{ front: 'One', back: '1' }, { front: 'Two', back: '2' }] });
  const edit = await call('edit_cards', { cards: [{ id: ids[0], back: 'I' }, { id: ids[1], back: 'II', hint: 'after one' }] });
  await call('set_stack_options', { stackId, options: { newLimit: 3 } });
  const { presets } = await tool('list_presets');
  await call('update_preset', { presetId: presets[0].id, options: { newPerDay: 7 } });
  await call('trash_stack', { stackId });
  const { trash } = await tool('list_trash').then((r) => ({ trash: r.items ?? r.trash ?? r.events }));
  await call('restore_from_trash', { trashId: trash[0].id ?? trash[0].trashId });
  const list = async (): Promise<Activity[]> => (await web('GET', '/api/history')).activity.filter((a: Activity) => a.connectionId);
  const lines = await list();
  assert.deepEqual(lines.map((a) => a.summary), [
    'Restored the stack Visible',
    'Deleted the stack Visible',
    'Changed New per Day in ' + presets[0].name,
    'Changed New per Day in Visible',
    'Edited 2 cards in Visible',
    'Added 2 cards to Visible',
  ]);
  assert.ok(lines.every((a) => a.name === 'ChatGPT' && !a.undoable));
  const edited = lines[4].parts.sort((a, b) => a.label.localeCompare(b.label));
  assert.deepEqual(edited, [{ label: 'One', value: '1 → I' }, { label: 'Two', value: '2 → II\nEmpty → after one' }]);
  assert.ok(edit.activityId);

  // An undone change says so on its own line.
  const pause = await call('set_suspension', { cardIds: ids, suspended: true });
  await call('undo_action', { activityId: pause.activityId });
  assert.deepEqual((await list()).slice(0, 1).map((a) => [a.summary, a.undone]), [['Paused 2 cards in Visible', true]]);
  assert.equal((await list()).length, lines.length + 1);

  const { sessionId } = await call('start_study', { stackId });
  for (let i = 0; i < 2; i++) {
    await call('next_card', { sessionId });
    await call('reveal_answer', { sessionId });
    await call('submit_rating', { sessionId, rating: 3 });
  }
  assert.deepEqual((await list()).slice(0, 2).map((a) => a.summary), ['Studied Visible, 2 cards', 'Paused 2 cards in Visible']);
  await web('DELETE', '/api/stats/history');
  assert.equal((await list())[0].summary, 'Paused 2 cards in Visible');
  assert.equal(handle.sqlite.prepare("SELECT count(*) n FROM mcp_records WHERE kind='activity' AND value LIKE '%Rate card%'").get()!.n, 0);
});

test('an assistant reads History only with its own permission, and sees what it can undo', async (t) => {
  const { web, tool, rpc, stackId, policy, handle } = await setup(t);
  // Permissions saved before Read History existed keep working, with it off.
  const { history: _, ...older } = policy.rights;
  handle.sqlite.prepare("INSERT OR REPLACE INTO mcp_records (kind, id, user_id, connection_id, value, expires_at) SELECT 'policy', id, id, '', ?, 9007199254740991 FROM users WHERE id = (SELECT user_id FROM stacks WHERE id = ?)")
    .run(JSON.stringify({ rights: older, revision: policy.revision }), stackId);
  const now = (await web('GET', '/api/connections')).policy;
  assert.equal(now.rights.history, 'off');
  const names = (await rpc('tools/list')).result.tools.map((x: { name: string }) => x.name);
  assert.ok(names.includes('get_stats') && !names.includes('list_changes'));

  const allow = Object.fromEntries(Object.keys(policy.rights).map((k) => [k, 'allow']));
  const open = await web('PATCH', '/api/connections/permissions', { rights: { ...allow, otherDrafts: 'off' }, revision: now.revision });
  const call = (name: string, args: object) => tool(name, { requestId: randomUUID(), ...args });
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Mine', back: 'Answer' }, 201);
  await call('edit_cards', { cards: [{ id, back: 'Better' }] });
  await web('POST', '/api/study/review', { cardId: id, rating: 3 });
  // A change to drafts that came from somewhere else.
  handle.sqlite.prepare("INSERT INTO mcp_records (kind, id, user_id, connection_id, value, expires_at) SELECT 'activity', 'drafts-of-other', user_id, 'other', ?, ? FROM stacks WHERE id = ?")
    .run(JSON.stringify({ id: 'drafts-of-other', connectionId: 'other', name: 'Other', revision: 1, summary: 'Secret drafts', icon: 'drafts', drafts: true, parts: [], time: Date.now(), outcome: 'Completed', undoable: false }), Date.now() + 86_400_000, stackId);

  const read = async () => (await tool('list_changes')).changes as any[];
  let changes = await read();
  assert.deepEqual(changes.slice(0, 3).map((c) => [c.by, c.summary.split(' ')[0], c.canUndo]), [['The user', 'Studied', false], ['ChatGPT', 'Edited', true], ['The user', 'Added', false]]);
  assert.equal(changes[0].activityId, null);
  assert.deepEqual(changes[1].details.map((d: any) => d.value), ['Answer', 'Better']);
  assert.ok(!Number.isNaN(Date.parse(changes[1].time)));
  const first = await tool('list_changes', { limit: 1 });
  assert.deepEqual([first.changes.length, first.total, first.nextOffset], [1, 5, 1]);
  await call('undo_action', { activityId: changes[1].activityId });
  assert.deepEqual((await read()).map((c) => [c.undone, c.canUndo])[1], [true, false]);

  // The other permissions still count.
  const less = await web('PATCH', '/api/connections/permissions', { rights: { ...open.rights, progress: 'off', otherDrafts: 'allow' }, revision: open.revision });
  changes = await read();
  assert.ok(changes.some((c) => c.summary === 'Secret drafts') && !changes.some((c) => c.summary.startsWith('Studied')));
  await web('PATCH', '/api/connections/permissions', { rights: { ...less.rights, library: 'off' }, revision: less.revision });
  await tool('list_changes', {}, true);
});

test('History keeps a small change of retention', async (t) => {
  const { web, tool, policy } = await setup(t);
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, presets: 'allow' } });
  const { presets } = await tool('list_presets');
  await tool('update_preset', { requestId: randomUUID(), presetId: presets[0].id, options: { desiredRetention: 0.904 } });
  const [line] = (await web('GET', '/api/history')).activity as Activity[];
  assert.equal(line.summary, 'Changed Retention in ' + presets[0].name);
  assert.deepEqual(line.parts.map((p) => p.value), ['90%', '90.4%']);
});

test('stats say when a stack with nothing due has cards again', async (t) => {
  const { web, tool, stackId, hidden } = await setup(t);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'One', back: '1' }, 201);
  const next = async () => Object.fromEntries((await tool('get_stats')).stackHealth.map((s: any) => [s.id, s.nextDue]));
  assert.deepEqual(await next(), { [stackId]: null, [hidden]: null });
  await web('POST', '/api/study/review', { cardId: id, rating: 4 });
  const { stacks } = await web('GET', '/api/stacks');
  const nextDueAt = stacks.find((s: any) => s.id === stackId).nextDueAt;
  assert.ok(nextDueAt > Date.now());
  assert.deepEqual(await next(), { [stackId]: new Date(nextDueAt).toISOString(), [hidden]: null });
});

test('two connections to one account stay separate across restarts and simultaneous retries', async (t) => {
  const { web, tool, stackId, authorize, restart, request, headers, token, policy } = await setup(t);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Original' }, 201);
  const args = { requestId: randomUUID(), cards: [{ id, front: 'Only once' }] };
  const [{ approvalId }, duplicate] = await Promise.all([tool('edit_cards', args), tool('edit_cards', args)]);
  assert.equal(duplicate.approvalId, approvalId);
  const redirectResponse = await authorize();
  const consent = new URL(redirectResponse.headers.get('location')!, config.origin).searchParams.get('authorize');
  await web('GET', '/api/connections/consent/' + consent);
  const { redirect } = await web('POST', '/api/connections/consent/' + consent, {
    allow: true,
    revision: policy.revision,
  });
  const code = new URL(redirect).searchParams.get('code')!;
  const second = await token({ ...request, code });
  const first = headers.authorization;
  headers.authorization = 'Bearer ' + second.access_token;
  assert.equal((await tool('get_request_status', { approvalId })).status, 'unavailable');
  const unrelated = await tool('edit_cards', args);
  assert.notEqual(unrelated.approvalId, approvalId);
  headers.authorization = first;
  restart();
  assert.equal((await tool('edit_cards', args)).approvalId, approvalId);
  await web('POST', '/api/approvals/' + approvalId, { allow: true });
  restart();
  const [a, b] = await Promise.all([tool('edit_cards', args), tool('edit_cards', args)]);
  assert.deepEqual(a, b);
  assert.equal(a.updated, 1);
  assert.equal((await tool('get_card', {cardId:id})).front, 'Only once');
  assert.equal((await tool('get_stack', { stackId })).count, 1);
  headers.authorization = 'Bearer ' + second.access_token;
  assert.equal((await tool('get_request_status', { approvalId })).status, 'unavailable');
});

test('the batch limit serializes submissions, permits appends and leaves drafts after revocation', async (t) => {
  const { web, rpc, tool, stackId, conn } = await setup(t);
  await web('PATCH', '/api/library/settings', { retention: 30, maxBatches: 1 });
  const params = () => ({
    name: 'submit_drafts',
    arguments: { requestId: randomUUID(), stackId, drafts: [{ front: 'Proposed' }] },
  });
  const attempts = await Promise.all([rpc('tools/call', params()), rpc('tools/call', params())]);
  assert.equal(attempts.filter((a) => a.result.isError).length, 1);
  const { batchId } = attempts.find((a) => !a.result.isError).result.structuredContent;
  await tool('submit_drafts', { requestId: randomUUID(), batchId, drafts: [{ front: 'More' }] });
  await web('DELETE', '/api/connections/' + conn);
  const list = await web('GET', '/api/library/drafts');
  assert.equal(list.batches.length, 1);
  assert.equal(list.batches[0].count, 2);
  assert.equal(list.batches[0].label, chatgpt.client_name);
});

test('tool discovery separates read, edit and Trash inputs and documents colors and pagination', async (t) => {
  const { rpc, tool } = await setup(t);
  const { tools } = (await rpc('tools/list')).result;
  const byName = Object.fromEntries(tools.map((entry: any) => [entry.name, entry]));
  assert.equal(new Set(tools.map((entry: any) => entry.description)).size, tools.length);
  for (const [name, keys] of Object.entries({
    get_draft_batch: ['batchId'],
    discard_batch: ['batchId', 'requestId'],
    move_cards: ['cardIds', 'stackId', 'requestId'],
    set_suspension: ['cardIds', 'suspended', 'requestId'],
    trash_cards: ['cardIds', 'requestId'],
  })) {
    const { inputSchema, annotations } = byName[name];
    assert.deepEqual(Object.keys(inputSchema.properties).sort(), keys.sort(), name);
    assert.deepEqual(inputSchema.required.sort(), keys, name);
    assert.equal(inputSchema.additionalProperties, false);
    assert.equal(annotations.readOnlyHint, name === 'get_draft_batch');
  }
  assert.deepEqual(byName.update_drafts.inputSchema.required.sort(), ['batchId', 'requestId']);
  assert.equal(byName.list_stacks.title, 'List stacks');
  for (const { name, title } of tools) assert.match(title, /^[A-Z][a-z ]+$/, name);
  for (const [name, field] of [
    ['delete_preset', 'options'],
    ['preview_import', 'previewId'],
    ['get_image', 'data'],
    ['get_forecast', 'limit'],
  ])
    assert.equal(field in byName[name].inputSchema.properties, false, name);
  for (const [name, field] of [
    ['update_preset', 'options'],
    ['import_cards', 'previewId'],
    ['attach_image', 'data'],
  ])
    assert.ok(byName[name].inputSchema.required.includes(field), name);
  for (const name of [
    'search_cards',
    'find_difficult_cards',
    'list_stacks',
    'get_stats',
    'get_review_history',
    'list_draft_batches',
  ]) {
    const output = byName[name].outputSchema.properties;
    assert.ok(output.total && output.nextOffset);
  }
  assert.ok(byName.list_stacks.outputSchema.properties.stacks.items.properties.count);
  const color = byName.create_stack.inputSchema.properties.tabColor;
  for (const key of stackColorKeys) assert.ok(color.description.includes(key));
  for (const tabColor of ['slate', 'hard', '#57e389', '#Ab12cD']) {
    const { id } = await tool('create_stack', { requestId: randomUUID(), name: 'Color ' + tabColor, tabColor });
    assert.equal((await tool('get_stack', { stackId: id })).tabColor, tabColor);
  }
  for (const tabColor of ['unknown', '#abc', '#GG1122']) {
    await tool('create_stack', { requestId: randomUUID(), name: 'Invalid', tabColor }, true);
  }
});

test('an assistant can send a waiting batch to another stack and sees which drafts have images', async (t) => {
  const { tool, web, stackId, hidden, policy } = await setup(t);
  const { revision } = await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, manageDrafts: 'allow', images: 'allow' } });
  await web('POST', '/api/cards', { stackId: hidden, front: 'Known', back: 'Answer' }, 201);
  const { batchId, draftIds } = await tool('submit_drafts', {
    requestId: randomUUID(), stackId, drafts: [{ front: 'Known', back: 'Answer' }, { front: 'Other', back: 'Answer' }],
  });
  const read = () => tool('get_draft_batch', { batchId });
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await tool('attach_image', { requestId: randomUUID(), batchId, draftId: draftIds[1], side: 'back', data });
  let batch = await read();
  assert.equal(batch.stackId, stackId);
  assert.deepEqual(batch.drafts.map((d: any) => [d.frontImage, d.backImage, d.off]), [[false, false, false], [false, true, false]]);
  // The other stack has one of the drafts already.
  const moved = await tool('update_drafts', { requestId: randomUUID(), batchId, stackId: hidden });
  assert.deepEqual([moved.stackId, moved.duplicates], [hidden, ['Known']]);
  batch = await read();
  assert.deepEqual([batch.stackId, ...batch.drafts.map((d: any) => d.off)], [hidden, true, false]);
  // A new stack is made only when its cards are added. The draft that was a duplicate comes back.
  await tool('update_drafts', { requestId: randomUUID(), batchId, newStackName: 'Fresh' });
  batch = await read();
  assert.deepEqual([batch.stackId, batch.newStackName, ...batch.drafts.map((d: any) => d.off)], [null, 'Fresh', false, false]);
  assert.equal((await tool('list_stacks')).total, 2);
  // A name that is in use means that stack.
  await tool('update_drafts', { requestId: randomUUID(), batchId, newStackName: ' visible ' });
  assert.equal((await read()).stackId, stackId);
  await tool('update_drafts', { requestId: randomUUID(), batchId }, true);
  await tool('update_drafts', { requestId: randomUUID(), batchId, stackId, newStackName: 'Both' }, true);
  await tool('update_drafts', { requestId: randomUUID(), batchId, stackId: 'stk_missing' }, true);
  // Asking covers the destination: the stack must still be there when the user approves.
  await web('PATCH', '/api/connections/permissions', { rights: policy.rights, revision });
  const { approvalId } = await tool('update_drafts', { requestId: randomUUID(), batchId, stackId: hidden });
  assert.match((await web('GET', '/api/approvals/' + approvalId)).summary, /^Send drafts to Hidden/);
  await web('DELETE', '/api/stacks/' + hidden);
  await web('POST', '/api/approvals/' + approvalId, { allow: true }, 404);
});

test('approvals show plain lines, and a form never shows text that the user wrote in a draft', async (t) => {
  const { rpc, tool, web, stackId } = await setup(t);
  const message = async (name: string, args: object) => {
    const { result } = await rpc('tools/call', { name, arguments: { requestId: randomUUID(), ...args } }, { elicitation: { form: {} } });
    assert.ok(result.inputRequests, JSON.stringify(result).slice(0, 300));
    const { params } = Object.values<any>(result.inputRequests)[0];
    if (name === 'trash_cards') assert.deepEqual(params.requestedSchema.properties, {});
    else assert.deepEqual(params.requestedSchema.properties.approval.enum, ['once', 'hour']);
    return params.message as string;
  };
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Old question', back: 'Old answer' }, 201);
  const card = await message('edit_cards', { cards: [{ id, back: 'New answer' }] });
  assert.match(card, /Card: Old question ·\nBack before: Old answer ·\nBack after: New answer$/);
  assert.match(await message('set_stack_options', { stackId, options: { newLimit: 5 } }), /New limit: none → 5$/);
  assert.match(await message('trash_cards', { cardIds: [id] }), /Old question$/);
  const { batchId, draftIds } = await tool('submit_drafts', { requestId: randomUUID(), stackId, drafts: [{ front: 'Sent', back: 'Before' }] });
  const change = (revision: number) => ({ batchId, changes: [{ id: draftIds[0], revision, back: 'After' }] });
  assert.match(await message('update_drafts', change(1)), /Card: Sent ·\nBack before: Before ·\nBack after: After$/);
  await web('PATCH', '/api/library/drafts/' + batchId + '/items/' + draftIds[0], { back: 'Private words', revision: 1 });
  const request = { requestId: randomUUID(), ...change(2) };
  const later = await message('update_drafts', request);
  assert.doesNotMatch(later, /Private words|Card:/);
  assert.match(later, /Its old text shows only in reverb\. ·\nBack after: After$/);
  // In reverb the user sees the old text, also when the request started as a form.
  for (const args of [request, { requestId: randomUUID(), ...change(2) }]) {
    const pending = await tool('update_drafts', args);
    assert.doesNotMatch(JSON.stringify(pending), /Private words/);
    assert.match((await web('GET', '/api/approvals/' + pending.approvalId)).details, /Back before: Private words\nBack after: After$/);
  }
});

test('an empty form approves, and a form that closes without an answer is not a refusal', async (t) => {
  const { rpc, web, stackId, policy, tool } = await setup(t);
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, submit: 'ask' } });
  const make = async (front: string) => (await web('POST', '/api/cards', { stackId, front }, 201)).id as string;
  const cardIds = [await make('First'), await make('Second')];
  const send = async (name: string, args: object, action?: string, content?: object): Promise<any> => {
    const id = action && Object.keys((await send(name, args)).inputRequests)[0];
    const inputResponses = id ? { [id]: { action, ...(content ? { content } : {}) } } : undefined;
    return (await rpc('tools/call', { name, arguments: args, ...(inputResponses ? { inputResponses } : {}) }, { elicitation: {} })).result;
  };
  const ids = (n: number) => ({ requestId: randomUUID(), cardIds: cardIds.slice(0, n) });
  const count = async () => (await tool('get_stack', { stackId })).count;
  for (const [action, status] of [['cancel', 'unanswered'], ['decline', 'declined']]) {
    const args = ids(2);
    assert.equal((await send('trash_cards', args, action)).structuredContent.status, status);
    // The same request again gives the same answer and asks nothing.
    assert.equal((await send('trash_cards', args)).structuredContent.status, status);
    assert.equal(await count(), 2);
  }
  // An app without line breaks still keeps the cards apart.
  const shown = Object.values<any>((await send('trash_cards', ids(2))).inputRequests)[0].params;
  assert.match(shown.message, /\n1\. (First|Second) ·\n2\. (First|Second)$/);
  assert.equal(shown.requestedSchema.type, 'object');
  assert.deepEqual(shown.requestedSchema.properties, {});
  // MCP sends empty content. Older apps filled in the only choice.
  assert.equal((await send('trash_cards', ids(1), 'accept', {})).structuredContent.updated, 1);
  cardIds.shift();
  assert.equal((await send('trash_cards', ids(1), 'accept', { approval: 'once' })).structuredContent.updated, 1);
  assert.equal(await count(), 0);
  // Claude cuts a longer message, so the whole text is reviewed in reverb instead.
  const drafts = (lines: number) => ({ requestId: randomUUID(), stackId, drafts: [{ front: 'Long', back: 'x\n'.repeat(lines) + 'end' }] });
  const message = Object.values<any>((await send('submit_drafts', drafts(700))).inputRequests)[0].params.message;
  assert.ok(message.length <= 4000 && message.endsWith('end'));
  const long = (await send('submit_drafts', drafts(1000))).structuredContent;
  assert.equal(long.status, 'pending');
  assert.match((await web('GET', '/api/approvals/' + long.approvalId)).details, /^Front: Long\nBack: x\n(x\n)+end$/);
});

test('a repeated card counts once, and two edits of one card are refused', async (t) => {
  const { tool, web, stackId, policy } = await setup(t);
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, pause: 'allow', edit: 'allow' } });
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Card' }, 201);
  assert.equal((await tool('set_suspension', { requestId: randomUUID(), cardIds: [id, id], suspended: true })).updated, 1);
  const twice = { requestId: randomUUID(), cards: [{ id, front: 'One' }, { id, back: 'Two' }] };
  assert.match((await tool('edit_cards', twice, true)).error, /each card once/);
});

test('a fault in the server reaches its log without card text, and a refusal does not', async (t) => {
  const { tool, web, stackId, handle, policy } = await setup(t);
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, edit: 'allow' } });
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Card' }, 201);
  const log = t.mock.method(console, 'error', () => {});
  await tool('get_card', { cardId: 'missing' }, true);
  assert.equal(log.mock.callCount(), 0);
  handle.sqlite.exec("CREATE TRIGGER broken BEFORE UPDATE ON cards BEGIN SELECT RAISE(ABORT, 'disk fault'); END");
  const failed = await tool('edit_cards', { requestId: randomUUID(), cards: [{ id, front: 'Private words' }] }, true);
  assert.deepEqual([failed.error, failed.status], ['Unable to complete this request.', 500]);
  assert.equal(log.mock.callCount(), 1);
  const said = log.mock.calls[0].arguments.map((a: any) => a?.stack ?? String(a)).join(' ');
  assert.match(said, /edit_cards.*disk fault/s);
  assert.doesNotMatch(said, /Private words/);
});

test('read-only draft calls and Trash reject unrelated fields before approval', async (t) => {
  const { tool, web, stackId, hidden, policy } = await setup(t);
  await web('PATCH', '/api/connections/permissions', {
    ...policy,
    rights: { ...policy.rights, manageDrafts: 'allow', move: 'allow', pause: 'allow' },
  });
  const { batchId } = await tool('submit_drafts', { requestId: randomUUID(), stackId, drafts: [{ front: 'Original' }] });
  const read = async () => (await tool('get_draft_batch', { batchId })).drafts[0];
  const { id, revision } = await read();
  const changes = [{ id, revision, front: 'Changed' }];
  await tool('update_drafts', { requestId: randomUUID(), batchId, changes: [{ id, revision, front: ' ' }] }, true);
  await tool('get_draft_batch', { batchId, changes }, true);
  await tool('discard_batch', { requestId: randomUUID(), batchId, changes }, true);
  assert.equal((await read()).front, 'Original');
  await tool('update_drafts', { requestId: randomUUID(), batchId, changes });
  assert.equal((await read()).front, 'Changed');
  await tool('update_drafts', { requestId: randomUUID(), batchId, changes }, true);
  const { id: cardId } = await web('POST', '/api/cards', { stackId, front: 'Keep' }, 201);
  const cardIds = [cardId];
  await tool('trash_cards', { requestId: randomUUID(), cardIds, suspended: true }, true);
  await tool('trash_cards', { requestId: randomUUID(), cardIds, stackId: hidden }, true);
  assert.equal((await web('GET', '/api/approvals')).pending.length, 0);
  await tool('set_suspension', { requestId: randomUUID(), cardIds, suspended: true });
  await tool('move_cards', { requestId: randomUUID(), cardIds, stackId: hidden });
  const moved = await tool('get_card', { cardId });
  assert.equal(moved.stackId, hidden);
  assert.equal(moved.suspended, true);
  const { approvalId } = await tool('trash_cards', { requestId: randomUUID(), cardIds });
  assert.equal((await web('GET', '/api/approvals/' + approvalId)).canRemember, false);
  await web('POST', '/api/approvals/' + approvalId, { allow: true });
  assert.equal((await tool('get_stack', { stackId: hidden })).count, 0);
});

test('stack counts and filtered totals agree across full, partial and empty pages', async (t) => {
  const { tool, web, other, stackId, hidden } = await setup(t);
  const cards = Array.from({ length: 31 }, (_, i) => ({ front: 'Match ' + i }));
  await web('POST', '/api/cards/bulk', { stackId, cards: [...cards, { front: 'Other' }] }, 201);
  const foreign = (await other('POST', '/api/stacks', { name: 'Private' }, 201)).id;
  await other('POST', '/api/cards', { stackId: foreign, front: 'Match' }, 201);
  const stacks = await tool('list_stacks', { limit: 1 });
  assert.equal(stacks.total, 2);
  assert.equal(stacks.nextOffset, 1);
  const { study, ...listed } = await tool('get_stack', { stackId });
  assert.deepEqual(stacks.stacks, [listed]);
  assert.equal(stacks.stacks[0].count, 32);
  const last = await tool('list_stacks', { limit: 1, offset: stacks.nextOffset });
  assert.equal(last.stacks[0].id, hidden);
  assert.equal(last.stacks[0].count, 0);
  assert.equal(last.nextOffset, null);
  const first = await tool('search_cards', { query: 'Match' });
  assert.equal(first.cards.length, 30);
  assert.equal(first.total, 31);
  assert.equal(first.nextOffset, 30);
  const second = await tool('search_cards', { query: 'Match', offset: first.nextOffset });
  assert.equal(second.total, 31);
  assert.equal(second.nextOffset, null);
  assert.equal(new Set([...first.cards, ...second.cards].map((c) => c.id)).size, 31);
  const beyond = await tool('search_cards', { query: 'Match', offset: 100 });
  assert.deepEqual(beyond, { cards: [], total: 31, nextOffset: null });
  const empty = { cards: [], total: 0, nextOffset: null };
  assert.deepEqual(await tool('search_cards', { suspended: true }), empty);
  assert.deepEqual(await tool('find_difficult_cards', { stackId }), empty);
});

const alerts = { study: true, time: '09:00', timeZone: 'Europe/Istanbul', drafts: true, approvals: true, badge: true };
function pushDevice(endpoint = 'https://web.push.apple.com/' + randomUUID()) {
  return {
    endpoint,
    keys: {
      auth: randomBytes(16).toString('base64url'),
      p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
    },
  };
}
test('ordinary adds land in Drafts, direct saves require the toggle, explicit drafts stay drafts', async (t) => {
  const { web, other, handle, stackId, tool, policy, rpc } = await setup(t);
  const subscription = pushDevice();
  const url = '/api/notifications';
  await web('PUT', url, { subscription, settings: alerts });
  await other('PUT', url, { subscription: pushDevice(), settings: alerts });
  const android = pushDevice('https://fcm.googleapis.com/fcm/send/' + randomUUID());
  await web('PUT', url, { subscription: android, settings: { ...alerts, drafts: false } });
  const args = {
    stackId,
    requestId: randomUUID(),
    cards: Array.from({ length: 10 }, (_, i) => ({ front: 'Private ' + i })),
  };
  const result = await tool('create_cards', args);
  assert.equal(result.received, 10);
  assert.equal(result.reviewUrl, config.origin + '/drafts/' + result.batchId);
  assert.deepEqual(await tool('create_cards', args), result);
  assert.equal((await web('GET', '/api/approvals')).pending.length, 0);
  assert.equal((await tool('get_stack', { stackId })).count, 0);
  const { batches } = await web('GET', '/api/library/drafts');
  assert.equal(batches.length, 1);
  assert.equal(batches[0].stackId, stackId);
  assert.equal(batches[0].count, 10);
  const sent: PushMessage[] = [];
  const deliver = () =>
    deliverNotifications(handle, config, Date.now(), async (sub, payload, TTL) => {
      assert.deepEqual(sub, subscription);
      const vapidDetails = pushIdentity({ ...config, appUrl: new URL('https://reverb.example') });
      const request = generateRequestDetails(sub, JSON.stringify(payload), { vapidDetails, TTL });
      assert.ok(request.body && !request.body.includes('drafts are ready'));
      assert.equal(request.headers['Content-Encoding'], 'aes128gcm');
      sent.push(payload);
    });
  await deliver();
  await deliver();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, '/drafts/' + result.batchId);
  assert.equal(sent[0].badge, 0);
  assert.doesNotMatch(JSON.stringify(sent), /Private|Visible/);
  const set = (revision: number, rights: object) =>
    web('PATCH', '/api/connections/permissions', { revision, rights: { ...policy.rights, ...rights } });
  const on = await set(policy.revision, { create: 'allow' });
  assert.equal((await tool('create_cards', { ...args, requestId: randomUUID() })).ids.length, 10);
  assert.equal(
    (await tool('submit_drafts', { requestId: randomUUID(), stackId, drafts: [{ front: 'Still a draft' }] })).received,
    1,
  );
  assert.equal((await tool('get_stack', { stackId })).count, 10);
  await set(on.revision, { create: 'off', submit: 'off' });
  assert.equal(
    (await rpc('tools/list')).result.tools.some((x: { name: string }) =>
      ['submit_drafts', 'create_cards'].includes(x.name),
    ),
    false,
  );
  const list = await web('GET', '/api/library/drafts');
  assert.equal(list.batches.length, 2);
  assert.equal((await other('POST', url + '/status', { url: subscription.endpoint })).settings, null);
});

test('push only for web approvals, dismiss resolved requests, remove dead subscriptions', async (t) => {
  const { web, rpc, handle, stackId, tool } = await setup(t);
  const subscription = pushDevice('https://fcm.googleapis.com/fcm/send/' + randomUUID());
  await web('PUT', '/api/notifications', { subscription, settings: { ...alerts, badge: false } });
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Secret' }, 201);
  const change = () => ({ requestId: randomUUID(), cards: [{ id, front: 'Private' }] });
  const input = change();
  const form = await rpc('tools/call', { name: 'edit_cards', arguments: input }, { elicitation: { form: {} } });
  assert.ok(form.result.inputRequests);
  const sent: PushMessage[] = [];
  const deliver = () =>
    deliverNotifications(handle, config, Date.now(), async (_, payload) => {
      sent.push(payload);
    });
  await deliver();
  assert.equal(sent.length, 0);
  const pending = await tool('edit_cards', input);
  await tool('edit_cards', input);
  await deliver();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, '/approve?approval=' + pending.approvalId);
  assert.equal(sent[0].badge, undefined);
  assert.doesNotMatch(JSON.stringify(sent), /Secret|Private/);
  const other = await tool('edit_cards', change());
  await web('POST', '/api/approvals/' + other.approvalId, { allow: false });
  await deliver();
  assert.equal(sent.length, 1);
  await tool('edit_cards', change());
  await deliverNotifications(handle, config, Date.now(), async () => {
    throw { statusCode: 410 };
  });
  assert.equal((await web('POST', '/api/notifications/status', { url: subscription.endpoint })).settings, null);
});

test('local reminders check the live study plan once a day and stop at remote sign-out', async (t) => {
  const { web, handle, stackId, app } = await setup(t);
  const session = await createSession(handle.db, config, 'owner');
  const headers = { ...json, cookie: SESSION_COOKIE_NAME + '=' + session.rawToken };
  const subscription = pushDevice();
  const data = { subscription, settings: alerts };
  const send = async (body: object) =>
    app.request('/api/notifications', { method: 'PUT', headers, body: JSON.stringify(body) });
  assert.equal((await send({ ...data, subscription: pushDevice('https://example.com/push') })).status, 400);
  assert.equal((await send({ ...data, settings: { ...alerts, time: '24:00' } })).status, 400);
  assert.equal((await send(data)).status, 200);
  const now = new Date();
  now.setUTCDate(now.getUTCDate() + 1);
  now.setUTCHours(6, 0, 0, 0);
  const start = +now,
    day = 86400000;
  const sent: PushMessage[] = [];
  const tick = async (at: number) => {
    await scheduleReminders(handle, at);
    await deliverNotifications(handle, config, at, async (_, payload) => {
      sent.push(payload);
    });
  };
  await tick(start);
  assert.equal(sent.length, 0);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Private' }, 201);
  await tick(start + day - 60000);
  assert.equal(sent.length, 0);
  await tick(start + day);
  await tick(start + day + 30000);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].badge, 1);
  await scheduleReminders(handle, start + 2 * day);
  await web('PATCH', '/api/cards/' + id, { suspended: true });
  await tick(start + 2 * day + 1000);
  assert.equal(sent.length, 1);
  await web('PATCH', '/api/cards/' + id, { suspended: false });
  await scheduleReminders(handle, start + 3 * day);
  await web('POST', '/api/auth/sessions/sign-out-others', {});
  await tick(start + 3 * day + 1000);
  assert.equal(sent.length, 1);
  assert.equal(handle.sqlite.prepare('select count(*) n from push_devices').get()!.n, 0);
  assert.equal(handle.sqlite.prepare('select count(*) n from push_queue').get()!.n, 0);
});

test('a missed reminder is sent late, but a time that has just passed waits for tomorrow', async (t) => {
  const { web, handle, stackId } = await setup(t);
  await web('POST', '/api/cards', { stackId, front: 'Private' }, 201);
  const subscription = pushDevice();
  const minute = 60_000;
  const day = 1440 * minute;
  const now = Math.floor(Date.now() / minute) * minute;
  const at = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  const save = (time: string) =>
    web('PUT', '/api/notifications', { subscription, settings: { ...alerts, timeZone: 'UTC', time } });
  const queued = async (when: number) => {
    await scheduleReminders(handle, when);
    const { n } = handle.sqlite.prepare("select count(*) n from push_queue where kind='study'").get()!;
    handle.sqlite.exec('delete from push_queue');
    return n;
  };
  await save(at(now - 10 * minute));
  assert.equal(await queued(now), 0);
  // A later time chosen on the same day still counts for today.
  await save(at(now + 10 * minute));
  assert.equal(await queued(now), 0);
  assert.equal(await queued(now + 10 * minute), 1);
  await save(at(now - 10 * minute));
  // The server was off at the exact minute on the next day.
  assert.equal(await queued(now + day), 1);
  assert.equal(await queued(now + day + minute), 0);
  // It was off for too long on the day after.
  assert.equal(await queued(now + 2 * day + 51 * minute), 0);
  assert.equal(await queued(now + 3 * day - 10 * minute), 1);
});

test('temporary delivery failures retry and disabling the alert cancels queued deliveries', async (t) => {
  const { handle, web, tool } = await setup(t);
  const subscription = pushDevice();
  const url = '/api/notifications';
  await web('PUT', url, { subscription, settings: alerts });
  const submit = () => tool('submit_drafts', { requestId: randomUUID(), newStackName: 'Alerts', drafts: [{ front: 'Retry' }] });
  await submit();
  const now = Date.now();
  let attempts = 0;
  const deliver = (time: number) => deliverNotifications(handle, config, time, async () => {
    attempts++;
    if (attempts === 1) throw { statusCode: 503 };
  });
  await deliver(now);
  await deliver(now + 1000);
  assert.equal(attempts, 1);
  await deliver(now + 60000);
  assert.equal(attempts, 2);
  await submit();
  await web('PUT', url, { subscription, settings: { ...alerts, drafts: false } });
  await deliver(now + 70000);
  assert.equal(attempts, 2);
  assert.equal(handle.sqlite.prepare('select count(*) n from push_queue').get()!.n, 0);
});

test('submit_drafts requires a stack or newStackName, defers stack creation, and merges matching names', async (t) => {
  const { web, rpc, tool, stackId } = await setup(t);

  // Server instructions and tool descriptions explain the stack name rules.
  const discovery = await rpc('server/discover', {});
  assert.match(discovery.result.instructions, /stackId or newStackName/);
  assert.match(discovery.result.instructions, /create_stack/);
  const listTools = (await rpc('tools/list')).result.tools as { name: string; description: string }[];
  const submitTool = listTools.find((x) => x.name === 'submit_drafts')!;
  const createStackTool = listTools.find((x) => x.name === 'create_stack')!;
  assert.match(submitTool.description, /newStackName/);
  assert.match(submitTool.description, /ask the user/);
  assert.match(submitTool.description, /\{\{word\}\}.*Headings, tables/, 'says how to format a card');
  assert.match(createStackTool.description, /hold drafts/);

  // New batch with neither stackId nor newStackName is refused with clear guidance.
  const missingErr = await tool('submit_drafts', { requestId: randomUUID(), drafts: [{ front: 'Orphan' }] }, true);
  assert.match(missingErr.error, /stackId.*newStackName/i);

  // New batch with both stackId and newStackName is refused.
  const bothErr = await tool(
    'submit_drafts',
    { requestId: randomUUID(), stackId, newStackName: 'Both', drafts: [{ front: 'Both' }] },
    true,
  );
  assert.match(bothErr.error, /not both/i);

  // New batch with newStackName saves the name on the batch without creating the stack yet.
  const stacksBefore = (await tool('list_stacks')).stacks.length;
  const batch1 = await tool('submit_drafts', {
    requestId: randomUUID(),
    newStackName: 'Japanese',
    drafts: [
      { front: '猫', back: 'cat' },
      { front: '犬', back: 'dog' },
    ],
  });
  assert.equal((await tool('list_stacks')).stacks.length, stacksBefore, 'stack is not created on submit');
  const b1 = await web('GET', '/api/library/drafts/' + batch1.batchId);
  assert.equal(b1.stackId, null);
  assert.equal(b1.newStackName, 'Japanese');

  // Appending to a newStackName batch needs neither stackId nor newStackName.
  await tool('submit_drafts', {
    requestId: randomUUID(),
    batchId: batch1.batchId,
    drafts: [{ front: '鳥', back: 'bird' }],
  });
  assert.equal((await web('GET', '/api/library/drafts/' + batch1.batchId)).drafts.length, 3);

  // Second batch submitted with matching name (different case and spaces) before the first is reviewed.
  const batch2 = await tool('submit_drafts', {
    requestId: randomUUID(),
    newStackName: '  japanese  ',
    drafts: [
      { front: '猫', back: 'cat' }, // duplicate of batch 1
      { front: '魚', back: 'fish' },
    ],
  });
  assert.equal((await tool('list_stacks')).stacks.length, stacksBefore);

  // User adds batch 1: creates the "Japanese" stack with 3 cards.
  const b1Ready = await web('GET', '/api/library/drafts/' + batch1.batchId);
  const add1 = await web('POST', '/api/library/drafts/' + batch1.batchId + '/add', {
    requestId: randomUUID(),
    revision: b1Ready.revision,
    stackId: null,
    newStackName: b1Ready.newStackName,
    items: b1Ready.drafts.map((d: { id: string; revision: number }) => ({ id: d.id, revision: d.revision })),
  });
  const japaneseId = add1.stackId;
  assert.equal((await tool('list_stacks')).stacks.length, stacksBefore + 1);

  // Adding batch 2 directly with the unreviewed duplicate is refused with 409 (same as an existing stack).
  const b2Raw = (await web('GET', '/api/library/drafts')).batches.find((b: { id: string }) => b.id === batch2.batchId);
  assert.ok(b2Raw);
  // Read batch 2: resolves to the now-existing "Japanese" stack and flags the duplicate "猫" as off.
  const b2Ready = await web('GET', '/api/library/drafts/' + batch2.batchId);
  assert.equal(b2Ready.stackId, japaneseId);
  assert.equal(b2Ready.newStackName, null);
  const dup = b2Ready.drafts.find((d: { front: string }) => d.front === '猫');
  const fresh = b2Ready.drafts.find((d: { front: string }) => d.front === '魚');
  assert.equal(dup.off, true, 'duplicate card already in Japanese stack is left out');
  assert.equal(fresh.off, false);

  // Even if the client submits newStackName: "japanese" with stackId: null, it adds to the same stack without making a second one.
  const add2 = await web('POST', '/api/library/drafts/' + batch2.batchId + '/add', {
    requestId: randomUUID(),
    revision: b2Ready.revision,
    stackId: null,
    newStackName: 'japanese',
    excluded: [{ id: dup.id, revision: dup.revision }],
    items: [{ id: fresh.id, revision: fresh.revision }],
  });
  assert.equal(add2.stackId, japaneseId);
  assert.equal((await tool('list_stacks')).stacks.length, stacksBefore + 1, 'still only one Japanese stack');
  assert.equal((await tool('get_stack', { stackId: japaneseId })).count, 4);

  // A third batch submitted via MCP with newStackName matching the existing "Japanese" stack resolves on submit.
  const batch3 = await tool('submit_drafts', {
    requestId: randomUUID(),
    newStackName: ' JAPANESE ',
    drafts: [
      { front: '犬', back: 'dog' },
      { front: '馬', back: 'horse' },
    ],
  });
  const b3 = await web('GET', '/api/library/drafts/' + batch3.batchId);
  assert.equal(b3.stackId, japaneseId);
  assert.equal(b3.newStackName, null);
  assert.equal(b3.drafts.find((d: { front: string }) => d.front === '犬').off, true);
  assert.equal(b3.drafts.find((d: { front: string }) => d.front === '馬').off, false);

  // When direct saving is off, create_cards converts to submit_drafts with stackId and still works.
  const viaCreate = await tool('create_cards', {
    requestId: randomUUID(),
    stackId: japaneseId,
    cards: [{ front: '花', back: 'flower' }],
  });
  assert.ok(viaCreate.reviewUrl);
  assert.equal(viaCreate.received, 1);

  // Duplicate check on /add when newStackName matches an existing stack without prior GET review returns 409.
  const batch4 = await tool('submit_drafts', {
    requestId: randomUUID(),
    newStackName: 'Temp New',
    drafts: [{ front: '猫', back: 'cat' }],
  });
  const b4 = await web('GET', '/api/library/drafts/' + batch4.batchId);
  await web(
    'POST',
    '/api/library/drafts/' + batch4.batchId + '/add',
    {
      requestId: randomUUID(),
      revision: b4.revision,
      stackId: null,
      newStackName: 'Japanese',
      items: [{ id: b4.drafts[0].id, revision: b4.drafts[0].revision }],
    },
    409,
  );
});

test('appending to a newStackName batch resolves to the real stack if created meanwhile (with or without name)', async (t) => {
  const { web, tool } = await setup(t);

  // Agent starts a batch for a new stack that does not exist yet.
  const { batchId } = await tool('submit_drafts', {
    requestId: randomUUID(),
    newStackName: 'Korean',
    drafts: [{ front: '물', back: 'water' }],
  });

  // User creates the "Korean" stack another way and adds a card to it.
  const created = await web('POST', '/api/stacks', { name: 'Korean' }, 201);
  await web('POST', '/api/cards', { stackId: created.id, front: '불', back: 'fire' }, 201);

  // Append WITHOUT newStackName/stackId: resolves to the real stack and flags duplicate "불".
  await tool('submit_drafts', {
    requestId: randomUUID(),
    batchId,
    drafts: [
      { front: '불', back: 'fire' },
      { front: '산', back: 'mountain' },
    ],
  });
  const afterFirstAppend = await web('GET', '/api/library/drafts/' + batchId);
  assert.equal(afterFirstAppend.stackId, created.id);
  assert.equal(afterFirstAppend.newStackName, null);
  assert.equal(afterFirstAppend.drafts.find((d: { front: string }) => d.front === '불').off, true);
  assert.equal(afterFirstAppend.drafts.find((d: { front: string }) => d.front === '산').off, false);

  // Start another named batch, then create the stack and append WITH the same newStackName: must succeed (no "Destination changed").
  const { batchId: batch2 } = await tool('submit_drafts', {
    requestId: randomUUID(),
    newStackName: 'Spanish',
    drafts: [{ front: 'agua', back: 'water' }],
  });
  const spanish = await web('POST', '/api/stacks', { name: 'Spanish' }, 201);
  await web('POST', '/api/cards', { stackId: spanish.id, front: 'fuego', back: 'fire' }, 201);

  await tool('submit_drafts', {
    requestId: randomUUID(),
    batchId: batch2,
    newStackName: '  spanish  ',
    drafts: [
      { front: 'fuego', back: 'fire' },
      { front: 'sol', back: 'sun' },
    ],
  });
  const afterSecondAppend = await web('GET', '/api/library/drafts/' + batch2);
  assert.equal(afterSecondAppend.stackId, spanish.id);
  assert.equal(afterSecondAppend.newStackName, null);
  assert.equal(afterSecondAppend.drafts.find((d: { front: string }) => d.front === 'fuego').off, true);
  assert.equal(afterSecondAppend.drafts.find((d: { front: string }) => d.front === 'sol').off, false);
});

test('an import says at the preview that direct saves are off', async (t) => {
  const { tool, stackId, web } = await setup(t);
  const { error } = await tool('preview_import', { stackId, format: 'csv', content: 'front,back\na,b' }, true);
  assert.match(error, /Add cards directly/);
  assert.equal((await web('GET', '/api/approvals')).pending.length, 0);
});

test('search ignores case in every alphabet and takes signs literally, as the app does', async (t) => {
  const { tool, web, stackId } = await setup(t);
  for (const front of ['Çay', '100% sure', 'İstanbul', 'Plain', 'Gezeravcı'])
    await web('POST', '/api/cards', { stackId, front, back: 'x' }, 201);
  for (const [query, found] of [
    ['çay', ['Çay']],
    ['istanbul', ['İstanbul']],
    ['%', ['100% sure']],
    ['_', []],
    ['PLAIN', ['Plain']],
    ['GEZERAVCI', ['Gezeravcı']],
  ] as const) {
    const result = await tool('search_cards', { query });
    assert.deepEqual(result.cards.map((c: any) => c.front), found, query);
    assert.equal(result.total, found.length);
    const app = await web('GET', '/api/cards?q=' + encodeURIComponent(query));
    assert.deepEqual(app.cards.map((c: any) => c.front), found, query);
  }
  const page = await tool('search_cards', { query: 'x', limit: 3 });
  assert.deepEqual([page.cards.length, page.total, page.nextOffset], [3, 5, 3]);
});

test('duplicates are named in drafts and left out of direct adds', async (t) => {
  const { tool, web, stackId, policy } = await setup(t);
  await web('POST', '/api/cards', { stackId, front: '2 + 3', back: '5' }, 201);
  const cards = [
    { front: '2 + 3', back: '5' },
    { front: '2 × 3', back: '6' },
    { front: '2 x 3?', back: 'six' },
    { front: '2 × 3', back: '6' },
  ];
  const drafts = await tool('submit_drafts', { stackId, drafts: cards, requestId: randomUUID() });
  assert.equal(drafts.received, 4);
  assert.deepEqual(drafts.duplicates, ['2 + 3', '2 × 3']);
  const set = (revision: number, rights: object) =>
    web('PATCH', '/api/connections/permissions', { revision, rights: { ...policy.rights, ...rights } });
  const on = await set(policy.revision, { create: 'allow', undo: 'allow' });
  const added = await tool('create_cards', { stackId, cards, requestId: randomUUID() });
  assert.equal(added.ids.length, 2);
  assert.deepEqual(added.duplicates, ['2 + 3', '2 × 3']);
  const none = await tool('create_cards', { stackId, cards, requestId: randomUUID() });
  assert.deepEqual([none.ids.length, none.duplicates.length], [0, 4]);
  await tool('undo_action', { activityId: none.activityId, requestId: randomUUID() }, true);
  const forced = await tool('create_cards', {
    stackId,
    cards: cards.slice(0, 1),
    allowDuplicates: true,
    requestId: randomUUID(),
  });
  assert.equal(forced.ids.length, 1);
  assert.equal((await tool('get_stack', { stackId })).count, 4);
  // Without permission to read the stack, the drafts reply must not reveal what is in it.
  await set(on.revision, { library: 'off' });
  const quiet = await tool('submit_drafts', { newStackName: 'Visible', drafts: cards, requestId: randomUUID() });
  assert.equal('duplicates' in quiet, false);
});

test('study options can be read, and a stack can change color', async (t) => {
  const { tool, web, stackId, hidden, policy } = await setup(t);
  await web('PATCH', '/api/connections/permissions', {
    ...policy,
    rights: { ...policy.rights, presets: 'allow', organize: 'allow' },
  });
  const { id: presetId } = await tool('create_preset', { name: 'Exam', requestId: randomUUID() });
  await tool('set_stack_options', {
    stackId,
    options: { presetId, newLimit: 7, reviewLimitToday: 12 },
    requestId: randomUUID(),
  });
  const { study } = await tool('get_stack', { stackId });
  assert.deepEqual(study, {
    presetId,
    presetName: 'Exam',
    newPerDay: 7,
    reviewsPerDay: 12,
    newLimit: 7,
    reviewLimit: null,
    newLimitToday: null,
    reviewLimitToday: 12,
  });
  assert.equal((await tool('get_stack', { stackId: hidden })).study.presetName, 'Default');
  const { presets } = await tool('list_presets');
  assert.deepEqual(presets.find((p: any) => p.id === presetId).stackIds, [stackId]);
  await tool('set_stack_color', { stackId, tabColor: 'plum', requestId: randomUUID() });
  assert.equal((await tool('get_stack', { stackId })).tabColor, 'plum');
  await tool('set_stack_color', { stackId, tabColor: 'unknown', requestId: randomUUID() }, true);
});

test('an assistant can read Trash and restore from it, within its permissions', async (t) => {
  const { tool, web, other, stackId, hidden, policy, handle } = await setup(t);
  const ids: string[] = [];
  for (const front of ['One', 'Two', 'Three'])
    ids.push((await web('POST', '/api/cards', { stackId, front, back: 'x' }, 201)).id);
  await web('POST', '/api/cards/batch', { cardIds: ids, action: 'delete' });
  const foreign = (await other('POST', '/api/stacks', { name: 'Other' }, 201)).id;
  await other('DELETE', '/api/stacks/' + foreign);
  const { items, total } = await tool('list_trash');
  assert.equal(total, 1);
  assert.deepEqual([items[0].kind, items[0].count, items[0].deletedBy], ['cards', 3, 'You']);
  const { trashId } = items[0];
  const inside = await tool('get_trash_item', { trashId, limit: 2 });
  assert.deepEqual([inside.cards.length, inside.total, inside.nextOffset], [2, 3, 2]);
  const asked = await tool('restore_from_trash', { trashId, cardIds: [ids[0]], stackId: hidden, requestId: randomUUID() });
  assert.equal(asked.status, 'pending');
  await web('POST', '/api/approvals/' + asked.approvalId, { allow: true });
  assert.equal((await tool('get_stack', { stackId: hidden })).count, 1);
  const on = await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, undo: 'allow' } });
  assert.equal((await tool('restore_from_trash', { trashId, requestId: randomUUID() })).restored, 2);
  assert.equal((await tool('get_stack', { stackId })).count, 2);
  await web('DELETE', '/api/stacks/' + stackId);
  const [stack] = (await tool('list_trash')).items;
  await tool('restore_from_trash', { trashId: stack.trashId, stackId: hidden, requestId: randomUUID() }, true);
  assert.equal((await tool('restore_from_trash', { trashId: stack.trashId, requestId: randomUUID() })).name, 'Visible');
  const discard = async (id: string) => {
    const [{ revision }] = (await web('GET', '/api/library/drafts')).batches.filter((b: any) => b.id === id);
    await web('DELETE', '/api/library/drafts/' + id, undefined, 200, { 'x-batch-revision': String(revision) });
  };
  // A discarded batch from another source stays out of sight until the user allows it.
  const { batchId } = await tool('submit_drafts', { stackId, drafts: [{ front: 'Mine' }], requestId: randomUUID() });
  await discard(batchId);
  const [mine] = (await tool('list_trash')).items;
  assert.equal(mine.kind, 'drafts');
  const back = await tool('restore_from_trash', { trashId: mine.trashId, requestId: randomUUID() });
  assert.equal(back.reviewUrl, config.origin + '/drafts/' + back.batchId);
  handle.sqlite.exec("UPDATE ai_boards SET connection_id='someone'");
  await discard(back.batchId);
  assert.equal((await tool('list_trash')).total, 0);
  await web('PATCH', '/api/connections/permissions', { revision: on.revision, rights: { ...on.rights, otherDrafts: 'allow' } });
  assert.equal((await tool('list_trash')).total, 1);
});

test('a lost refresh reply has only one successor and reusing it after rotation revokes the connection', async (t) => {
  const { app, token, auth, headers, handle } = await setup(t);
  const grant_type = 'refresh_token';
  const original = { grant_type, refresh_token: auth.refresh_token };
  const first = await token(original);
  const retry = await token(original);
  assert.equal(first.refresh_token === retry.refresh_token, true);
  const latest = await token({ grant_type, refresh_token: retry.refresh_token });
  await token(original, 400);
  // Reuse after the replacement rotated revokes the connection and commits it.
  await token({ grant_type, refresh_token: latest.refresh_token }, 400);
  assert.equal((await app.request('/mcp', { headers })).status, 401);
  assert.equal(handle.sqlite.prepare("SELECT count(*) n FROM mcp_records WHERE kind='refresh'").get()!.n, 0);
});

test('a client can still revoke with its last token after losing the refresh reply', async (t) => {
  const { app, token, auth, headers } = await setup(t);
  await token({ grant_type: 'refresh_token', refresh_token: auth.refresh_token });
  await app.request('/oauth/revoke', {
    method: 'POST',
    body: new URLSearchParams({ client_id: chatgpt.client_id, token: auth.refresh_token }),
  });
  assert.equal((await app.request('/mcp', { headers })).status, 401);
});

test('direct saves and import previews need permission to compare against saved cards', async (t) => {
  const { tool, web, stackId, policy } = await setup(t);
  const card = { front: 'Secret', back: 'answer' };
  await web('POST', '/api/cards', { stackId, ...card }, 201);
  const file = { stackId, format: 'csv', content: 'front,back\nSecret,answer' };
  const direct = { stackId, cards: [card], requestId: randomUUID() };
  const rights = { ...policy.rights, create: 'allow', import: 'allow', library: 'off' };
  const off = await web('PATCH', '/api/connections/permissions', { revision: policy.revision, rights });
  await tool('create_cards', direct, true);
  await tool('preview_import', file, true);
  await web('PATCH', '/api/connections/permissions', { revision: off.revision, rights: { ...rights, library: 'ask' } });
  assert.equal((await tool('create_cards', direct)).status, 'pending');
  assert.equal((await tool('preview_import', file)).status, 'pending');
});

test('a direct add names a card with a known front, and imports keep different hidden words and negative numbers', async (t) => {
  const { tool, web, stackId, policy } = await setup(t);
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, create: 'allow', import: 'allow' } });
  const cards = [{ front: 'Bank', back: 'Ufer' }, { front: 'Bank', back: 'Geldinstitut' }];
  const added = await tool('create_cards', { stackId, cards, requestId: randomUUID() });
  // The same front with another answer is most often a repeat. The assistant hears of it and can add it on request.
  assert.deepEqual([added.ids.length, added.duplicates], [1, ['Bank']]);
  const both = await tool('create_cards', { stackId, cards: [cards[1]], allowDuplicates: true, requestId: randomUUID() });
  assert.equal(both.ids.length, 1);
  const file = { stackId, format: 'csv', content: 'front,back\n{{A}} is B,\nA is {{B}},\nRoot,5\nRoot,-5' };
  assert.equal((await tool('preview_import', file)).duplicates, 0);
});

test('an import cannot save a different selection after the preview', async (t) => {
  const { tool, web, stackId, policy } = await setup(t);
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, create: 'allow', import: 'allow' } });
  const card = { front: 'First', back: '1' };
  const { id } = await web('POST', '/api/cards', { stackId, ...card }, 201);
  const file = { stackId, format: 'csv', content: 'front,back\nFirst,1\nSecond,2' };
  const { previewId } = await tool('preview_import', file);
  await web('POST', '/api/cards/batch', { cardIds: [id], action: 'delete' });
  await web('POST', '/api/cards', { stackId, front: 'Second', back: '2' }, 201);
  await tool('import_cards', { ...file, previewId, requestId: randomUUID() }, true);
});

test('restoring to another stack respects Move and identifies the destination for approval', async (t) => {
  const { tool, web, stackId, hidden, policy } = await setup(t);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Move me' }, 201);
  await web('POST', '/api/cards/batch', { cardIds: [id], action: 'delete' });
  const [{ trashId }] = (await tool('list_trash')).items;
  const rights = { ...policy.rights, move: 'off', undo: 'allow' };
  const off = await web('PATCH', '/api/connections/permissions', { revision: policy.revision, rights });
  const args = { trashId, stackId: hidden, requestId: randomUUID() };
  await tool('restore_from_trash', args, true);
  await web('PATCH', '/api/connections/permissions', { revision: off.revision, rights: { ...rights, move: 'ask' } });
  assert.equal((await tool('restore_from_trash', args)).status, 'pending');
  const [approval] = (await web('GET', '/api/approvals')).pending;
  assert.ok(approval.summary.includes((await tool('get_stack', { stackId: hidden })).name));
});

test('Trash asks before showing or restoring another assistant’s drafts', async (t) => {
  const { tool, web, stackId, handle, policy } = await setup(t);
  const { batchId } = await tool('submit_drafts', { stackId, drafts: [{ front: 'Private' }], requestId: randomUUID() });
  handle.sqlite.exec("UPDATE ai_boards SET connection_id='someone'");
  const [{ revision }] = (await web('GET', '/api/library/drafts')).batches;
  await web('DELETE', '/api/library/drafts/' + batchId, undefined, 200, { 'x-batch-revision': String(revision) });
  await web('PATCH', '/api/connections/permissions', {
    ...policy, rights: { ...policy.rights, otherDrafts: 'ask', undo: 'allow' },
  });
  const list = await tool('list_trash');
  assert.equal(list.status, 'pending');
  await web('POST', '/api/approvals/' + list.approvalId, { allow: true });
  const [{ trashId }] = (await tool('get_request_status', { approvalId: list.approvalId })).items;
  assert.equal((await tool('get_trash_item', { trashId })).status, 'pending');
  assert.equal((await tool('restore_from_trash', { trashId, requestId: randomUUID() })).status, 'pending');
});

test('every count of due cards agrees, and new cards are counted apart', async (t) => {
  const { tool, web, stackId, hidden, handle } = await setup(t);
  await web('POST', '/api/cards/bulk', { stackId, cards: Array.from({ length: 30 }, (_, i) => ({ front: 'New ' + i, back: 'x' })) }, 201);
  await web('POST', '/api/cards/bulk', { stackId: hidden, cards: Array.from({ length: 5 }, (_, i) => ({ front: 'Known ' + i, back: 'x' })) }, 201);
  const known = (await tool('search_cards', { stackId: hidden })).cards;
  const set = (id: string, patch: Partial<typeof cards.$inferInsert>) => handle.db.update(cards).set(patch).where(eq(cards.id, id));
  const now = Date.now();
  const laterToday = studyDayBounds(now, 'UTC').end - 60_000;
  await set(known[0].id, { state: 2, due: now - 1000 });
  await set(known[1].id, { state: 2, due: now + 3 * 86400000 });
  // Paused overdue card is excluded from due counts and forecast.
  await set(known[2].id, { state: 2, due: now - 1000, suspended: true });
  // Review card due later today (before the 4 AM study day ends) counts as due today.
  await set(known[3].id, { state: 2, due: laterToday });
  const due = await tool('search_cards', { state: 'due' });
  assert.deepEqual(due.cards.map((c: any) => c.id).sort(), [known[0].id, known[3].id].sort());
  assert.equal((await tool('search_cards', { state: 'due', suspended: true })).total, 0);
  assert.equal((await tool('get_forecast')).forecast[0].count, 2);
  // 30 + 1 new cards, but the Default preset allows 20 a day in all.
  const all = await tool('get_stats');
  assert.deepEqual(all.dueToday, { cards: 22, newCards: 20, reviews: 2 });
  assert.equal((await web('GET', '/api/stacks')).totalDue, 22);
  const one = await tool('get_stats', { stackId: hidden });
  assert.deepEqual(one.dueToday, { cards: 3, newCards: 1, reviews: 2 });
  assert.deepEqual([one.stackHealth[0].dueCount, one.stackHealth[0].dueNew], [3, 1]);
});

test('cards carry their schedule only while progress may be read, and hints are searched', async (t) => {
  const { tool, web, stackId, handle, policy } = await setup(t);
  const { id: cardId } = await web('POST', '/api/cards', { stackId, front: 'Front', back: 'Back', hint: 'Clue' }, 201);
  const fresh = await tool('get_card', { cardId });
  assert.deepEqual([fresh.state, fresh.due, fresh.lapses], ['new', null, 0]);
  await handle.db.update(cards).set({ state: 3, due: 1800000000000, lapses: 2 }).where(eq(cards.id, cardId));
  for (const card of [await tool('get_card', { cardId }), (await tool('search_cards', { query: 'CLUE' })).cards[0]])
    assert.deepEqual([card.state, card.due, card.lapses], ['relearning', '2027-01-15T08:00:00.000Z', 2]);
  assert.equal((await tool('find_difficult_cards')).total, 0);
  assert.equal((await tool('find_difficult_cards', { minLapses: 2 })).total, 1);
  // When progress is Ask, reading a card or searching without a progress filter omits schedule fields.
  const askPol = await web('PATCH', '/api/connections/permissions', {
    ...policy,
    rights: { ...policy.rights, progress: 'ask', presets: 'allow' },
  });
  for (const card of [await tool('get_card', { cardId }), (await tool('search_cards')).cards[0]])
    for (const field of ['state', 'due', 'lapses']) assert.equal(field in card, false, field);
  assert.equal((await tool('set_stack_options', { stackId, options: { presetId: 'prs_missing' }, requestId: randomUUID() }, true)).status, 404);
  await web('PATCH', '/api/connections/permissions', { ...askPol, rights: { ...askPol.rights, progress: 'off' } });
  for (const card of [await tool('get_card', { cardId }), (await tool('search_cards')).cards[0]])
    for (const field of ['state', 'due', 'lapses']) assert.equal(field in card, false, field);
  const { error, status } = await tool('search_cards', { state: 'due' }, true);
  assert.match(error, /“Read progress and review history” is off/);
  assert.equal(status, 403);
  assert.equal((await tool('get_card', { cardId: 'missing' }, true)).status, 404);
});

test('review history names the card and gives readable times', async (t) => {
  const { tool, web, stackId, policy } = await setup(t);
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, trash: 'allow' } });
  const { id: cardId } = await web('POST', '/api/cards', { stackId, front: 'Front', back: 'Back' }, 201);
  await web('POST', '/api/study/review', { cardId, rating: 3, mode: 'fsrs', recallMode: 'flip', elapsedMs: 1, clientReviewId: randomUUID() });
  const [review] = (await tool('get_review_history')).reviews;
  assert.deepEqual([review.cardId, review.front], [cardId, 'Front']);
  assert.equal(new Date(review.reviewedAt).toISOString(), review.reviewedAt);
  await tool('trash_cards', { cardIds: [cardId], requestId: randomUUID() });
  const [afterDelete] = (await tool('get_review_history')).reviews;
  assert.deepEqual([afterDelete.cardId, afterDelete.front], [null, null]);
  assert.equal(new Date(afterDelete.reviewedAt).toISOString(), afterDelete.reviewedAt);
});

test('drafts that look wrong or wait in another batch are kept and named', async (t) => {
  const { tool, web, stackId, policy, handle } = await setup(t);
  const submit = (drafts: object[], to: object = { stackId }) =>
    tool('submit_drafts', { ...to, drafts, requestId: randomUUID() });
  const first = await submit([
    { front: 'broken cloze {{oops' },
    { front: 'No answer' },
    { front: 'A {{fine}} cloze' },
    { front: 'Fine', back: 'Yes' },
  ]);
  assert.deepEqual(first.warnings.map((w: any) => [w.front, w.problems.length]), [['broken cloze {{oops', 1], ['No answer', 1]]);
  assert.equal(first.received, 4);
  assert.deepEqual(first.duplicates, []);
  const again = await submit([{ front: 'fine?', back: 'Yes' }, { front: 'Other', back: 'No' }]);
  assert.deepEqual(again.warnings.map((w: any) => w.front), ['fine?']);
  assert.deepEqual((await submit([{ front: 'Fine', back: 'Yes' }], { newStackName: 'Elsewhere' })).warnings, []);
  assert.equal((await submit([{ front: 'Fine', back: 'Yes' }], { newStackName: 'elsewhere' })).warnings.length, 1);
  // Strict stack name folding matches Turkish İ/i and keeps Kır and Kir separate.
  const izmir1 = await submit([{ front: 'Aegean', back: 'Sea' }], { newStackName: 'İzmir' });
  assert.deepEqual(izmir1.warnings, []);
  const izmir2 = await submit([{ front: 'Aegean', back: 'Sea' }], { newStackName: 'izmir' });
  assert.equal(izmir2.warnings.length, 1);
  assert.equal((await web('GET', '/api/library/drafts/' + izmir2.batchId)).elsewhere, 1);
  assert.deepEqual((await submit([{ front: 'Field', back: 'Country' }], { newStackName: 'Kır' })).warnings, []);
  assert.deepEqual((await submit([{ front: 'Field', back: 'Country' }], { newStackName: 'Kir' })).warnings, []);
  // A batch submitted with newStackName still matches once that stack is created.
  const bioBefore = await submit([{ front: 'ATP', back: 'Energy' }], { newStackName: 'Biology' });
  assert.deepEqual(bioBefore.warnings, []);
  const bioStack = await web('POST', '/api/stacks', { name: 'Biology' }, 201);
  const bioAfter = await submit([{ front: 'ATP', back: 'Energy' }], { stackId: bioStack.id });
  assert.equal(bioAfter.warnings.length, 1);
  assert.equal((await web('GET', '/api/library/drafts/' + bioAfter.batchId)).elsewhere, 1);
  // findStackByName also matches Turkish İ/i when resolving newStackName to an existing stack.
  const istanbul = await web('POST', '/api/stacks', { name: 'İstanbul' }, 201);
  const istBatch = await submit([{ front: 'Bosphorus', back: 'Strait' }], { newStackName: 'istanbul' });
  assert.equal((await web('GET', '/api/library/drafts/' + istBatch.batchId)).stackId, istanbul.id);
  // A batch from another source stays private until the assistant may read it.
  await handle.db.update(aiBoards).set({ connectionId: 'another' });
  assert.deepEqual((await submit([{ front: 'Fine', back: 'Yes' }], { newStackName: 'Elsewhere' })).warnings, []);
  await handle.db.update(aiBoards).set({ connectionId: 'another' });
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, otherDrafts: 'allow' } });
  assert.equal((await submit([{ front: 'Fine', back: 'Yes' }], { newStackName: 'Elsewhere' })).warnings.length, 1);
});

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFgAI/ScL6OwAAAABJRU5ErkJggg==', 'base64');
/** A website with /good.png. Everything else is missing. `wait` holds the answers back. */
function website() {
  const site = { asked: [] as string[], wait: Promise.resolve() };
  const openImage: OpenImage = async (url) => {
    site.asked.push(url.href);
    await site.wait;
    const good = url.pathname.startsWith('/good');
    return {
      status: good ? 200 : 404,
      headers: { 'content-type': 'image/png' },
      body: (async function* () { yield PIXEL; })(),
      close: () => {},
    };
  };
  return { site, openImage };
}

test('images from links: drafts come first, one approval shows every link, and a bad link does not stop the rest', async (t) => {
  const { site, openImage } = website();
  const { tool, web, other, stackId, handle, rpc } = await setup(t, { ...chatgpt }, openImage);
  const sent = await tool('submit_drafts', { requestId: randomUUID(), stackId, drafts: [{ front: 'Robin' }, { front: 'Wren' }, { front: 'Owl' }] });
  assert.equal(sent.draftIds.length, 3);
  const [robin, wren, owl] = sent.draftIds;
  const args = {
    requestId: randomUUID(),
    images: [
      { draftId: robin, side: 'front', url: 'https://birds.example/good.png?q=1' },
      { draftId: wren, side: 'back', url: 'https://birds.example/missing.png' },
      { draftId: owl, side: 'front', url: 'https://birds.example/good.png?q=1' },
    ],
  };
  const ask = await tool('add_images', args);
  assert.equal(ask.status, 'pending');
  assert.deepEqual(site.asked, [], 'nothing is opened before the user agrees');
  const review = await web('GET', '/api/approvals/' + ask.approvalId);
  assert.deepEqual(review.preview.images[0], { front: 'Robin', side: 'front', url: 'https://birds.example/good.png?q=1', replaces: false });
  await other('POST', '/api/approvals/' + ask.approvalId, { allow: true }, 409);

  // Before the approval, the user puts an own picture on the owl. It stays, and the others still work.
  const own = await web('GET', '/api/library/drafts/' + sent.batchId);
  handle.sqlite.prepare("INSERT INTO media (id,user_id,mime_type,ext,size_bytes,created_at) VALUES ('med_own','owner','image/png','png',1,1)").run();
  await web('PATCH', `/api/library/drafts/${sent.batchId}/items/${owl}`, { frontImageId: 'med_own', revision: own.drafts[2].revision });
  assert.deepEqual(await web('POST', '/api/approvals/' + ask.approvalId, { allow: true }), { ok: true, added: 1, failed: 2 });
  await web('POST', '/api/approvals/' + ask.approvalId, { allow: true }, 409);

  const done = await tool('get_request_status', { approvalId: ask.approvalId });
  assert.equal(done.added, 1);
  assert.deepEqual(done.failed.map((f: any) => f.draftId).sort(), [wren, owl].sort());
  assert.match(done.failed.find((f: any) => f.draftId === wren).reason, /404/);
  assert.match(done.failed.find((f: any) => f.draftId === owl).reason, /already/);
  assert.deepEqual((await tool('add_images', args)).failed, done.failed, 'a retry gets the same answer, with no second download');
  assert.equal(site.asked.length, 2, 'the same link is opened once');

  // The words did not change: an edit that started before the images is not a conflict. To add the cards, the user sees the batch first.
  await web('PATCH', `/api/library/drafts/${sent.batchId}/items/${robin}`, { back: 'A bird', revision: own.drafts[0].revision });
  const now = await web('GET', '/api/library/drafts/' + sent.batchId);
  assert.ok(now.revision > own.revision);
  assert.ok(now.drafts[0].frontImageId);
  assert.equal(now.drafts[2].frontImageId, 'med_own');
  // It can look at its own picture without another question.
  const look = await rpc('tools/call', { name: 'get_image', arguments: { batchId: sent.batchId, draftId: robin, side: 'front' } });
  assert.equal(look.result.content[0].data, PIXEL.toString('base64'));
});

test('while an assistant waits for a website, everyone else goes on, and a change of permissions still counts', async (t) => {
  const { site, openImage } = website();
  const { tool, web, stackId, policy } = await setup(t, { ...chatgpt }, openImage);
  const rights = { ...policy.rights, images: 'allow', edit: 'allow', undo: 'allow' };
  let { revision } = await web('PATCH', '/api/connections/permissions', { ...policy, rights });
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Robin' }, 201);
  const args = () => ({ requestId: randomUUID(), images: [{ cardId: id, side: 'front', url: 'https://birds.example/good.png' }] });
  const hold = () => {
    let go!: () => void;
    site.wait = new Promise((resolve) => (go = resolve));
    return go;
  };
  const started = async (n: number) => {
    while (site.asked.length < n) await new Promise((r) => setTimeout(r, 2));
  };

  let go = hold();
  let adding = tool('add_images', args());
  await started(1);
  // These would never end if the download held the database.
  await web('POST', '/api/study/review', { cardId: id, rating: 3 });
  await web('PATCH', '/api/cards/' + id, { back: 'A bird' });
  await tool('add_images', args(), true); // One set at a time.
  go();
  const added = await adding;
  assert.equal(added.added, 1);
  const card = async () => (await web('GET', `/api/cards?stackId=${stackId}`)).cards.find((c: any) => c.id === id);
  assert.ok((await card()).frontImageId);
  assert.equal((await card()).back, 'A bird', 'the edit made during the download stays');

  // A side that has an image keeps it, unless the assistant says to replace it.
  assert.match((await tool('add_images', args(), true)).error, /has an image already/);
  await tool('undo_action', { requestId: randomUUID(), activityId: added.activityId });
  assert.equal((await card()).frontImageId, null);

  // Turned off during the download: nothing is added.
  go = hold();
  adding = tool('add_images', args(), true);
  await started(2);
  ({ revision } = await web('PATCH', '/api/connections/permissions', { rights: { ...rights, images: 'off' }, revision }));
  go();
  await adding;
  assert.equal((await card()).frontImageId, null);
});

test('add_images refuses links and targets that make no sense before it asks the user', async (t) => {
  const { openImage } = website();
  const { tool, web, other, stackId } = await setup(t, { ...chatgpt }, openImage);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Robin' }, 201);
  const foreignStack = (await other('POST', '/api/stacks', { name: 'Private' }, 201)).id;
  const foreign = (await other('POST', '/api/cards', { stackId: foreignStack, front: 'Private' }, 201)).id;
  const url = 'https://birds.example/good.png';
  const { draftIds } = await tool('submit_drafts', { requestId: randomUUID(), stackId, drafts: [{ front: 'Wren' }] });
  for (const [images, error] of [
    [[{ cardId: id, side: 'front', url: 'http://birds.example/good.png' }], /Link 1 is not the https address/],
    [[{ cardId: foreign, side: 'front', url }], /not found/],
    [[{ draftId: 'nothing', side: 'front', url }], /not in Drafts any more/],
    [[{ side: 'front', url }], /draftId or a cardId/],
    [[{ cardId: id, side: 'front', url }, { draftId: draftIds[0], side: 'front', url }], /draftId or a cardId/],
    [[{ cardId: id, side: 'front', url }, { cardId: id, side: 'front', url }], /at most one image/],
  ] as const)
    assert.match((await tool('add_images', { requestId: randomUUID(), images }, true)).error, error);
});

const shownUrl = 'https://birds.example/good-shown.png';
const hiddenUrl = 'https://birds.example/good-hidden.png';

test('image forms open only shown links', async (t) => {
  const { site, openImage } = website();
  const { web, stackId, handle, rpc } = await setup(t, chatgpt, openImage);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Owl' }, 201);
  handle.sqlite.exec("INSERT INTO media VALUES ('med_own','owner','image/png','png',1,1)");
  await web('PATCH', '/api/cards/' + id, { backImageId: 'med_own' });
  const images = [{ cardId: id, side: 'front', url: shownUrl }, { cardId: id, side: 'back', url: hiddenUrl }];
  const params = { name: 'add_images', arguments: { requestId: randomUUID(), images } };
  const submit = async (inputResponses?: object) =>
    (await rpc('tools/call', { ...params, inputResponses }, { elicitation: {} })).result;
  const { inputRequests } = await submit();
  assert.ok(JSON.stringify(inputRequests).includes(shownUrl));
  assert.ok(!JSON.stringify(inputRequests).includes(hiddenUrl));
  await web('PATCH', '/api/cards/' + id, { backImageId: null });
  const answer = { [Object.keys(inputRequests)[0]]: { action: 'accept', content: { approval: 'once' } } };
  const done = await submit(answer);
  assert.equal(done.structuredContent.added, 1);
  assert.equal(done.structuredContent.failed[0].url, hiddenUrl);
  assert.deepEqual(await submit(answer), done);
  assert.deepEqual(site.asked, [shownUrl]);
});

test('restoring a batch cannot expand an image approval', async (t) => {
  const { site, openImage } = website();
  const { tool, web, policy } = await setup(t, chatgpt, openImage);
  await web('PATCH', '/api/connections/permissions', {
    ...policy, rights: { ...policy.rights, trash: 'allow', undo: 'allow', manageDrafts: 'allow' },
  });
  const batch = (front: string) => tool('submit_drafts', { requestId: randomUUID(), newStackName: front, drafts: [{ front }] });
  const one = await batch('One');
  const two = await batch('Two');
  const gone = await tool('discard_batch', { requestId: randomUUID(), batchId: two.batchId });
  const images = [
    { draftId: one.draftIds[0], side: 'front', url: shownUrl },
    { draftId: two.draftIds[0], side: 'front', url: hiddenUrl },
  ];
  const { approvalId } = await tool('add_images', { requestId: randomUUID(), images });
  const path = '/api/approvals/' + approvalId;
  const review = await web('GET', path);
  assert.deepEqual(review.preview.images.map((i: { url: string }) => i.url), [shownUrl]);
  await tool('undo_action', { requestId: randomUUID(), activityId: gone.activityId });
  assert.deepEqual((await web('GET', path)).preview, review.preview);
  assert.deepEqual(await web('POST', path, { allow: true }), { ok: true, added: 1, failed: 1 });
  assert.deepEqual(site.asked, [shownUrl]);
  assert.equal((await tool('get_request_status', { approvalId })).failed[0].draftId, two.draftIds[0]);
});

test('an approved addition cannot become a replacement', async (t) => {
  const { site, openImage } = website();
  const { tool, web, stackId, handle } = await setup(t, chatgpt, openImage);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Owl' }, 201);
  const images = [{ cardId: id, side: 'front', replace: true, url: shownUrl }];
  const { approvalId } = await tool('add_images', { requestId: randomUUID(), images });
  const path = '/api/approvals/' + approvalId;
  assert.equal((await web('GET', path)).preview.images[0].replaces, false);
  handle.sqlite.exec("INSERT INTO media VALUES ('med_own','owner','image/png','png',1,1)");
  await web('PATCH', '/api/cards/' + id, { frontImageId: 'med_own' });
  await web('POST', path, { allow: true }, 409);
  assert.deepEqual(site.asked, []);
});

test('one hour covers the same batches and image action', async (t) => {
  const { site, openImage } = website();
  const { tool, web, policy } = await setup(t, chatgpt, openImage);
  const batch = (front: string) => tool('submit_drafts', { requestId: randomUUID(), newStackName: front, drafts: [{ front }] });
  const a = await batch('A');
  const b = await batch('B');
  const remember = async (ask: { approvalId: string }) =>
    web('POST', '/api/approvals/' + ask.approvalId, { allow: true, hour: true });
  const add = (draftId: string, side = 'front') => tool('add_images', {
    requestId: randomUUID(), images: [{ draftId, side, url: shownUrl, replace: true }],
  });
  await remember(await add(a.draftIds[0]));
  assert.equal((await add(a.draftIds[0], 'back')).added, 1);
  assert.equal((await add(a.draftIds[0])).status, 'pending', 'replacing an image needs approval');
  assert.equal((await add(b.draftIds[0])).status, 'pending');
  assert.equal(site.asked.length, 2);

  const attach = (batchId: string, draftId: string) => tool('attach_image', {
    requestId: randomUUID(), batchId, draftId, side: 'front', data: PIXEL.toString('base64'),
  });
  await remember(await attach(a.batchId, a.draftIds[0]));
  assert.equal((await attach(b.batchId, b.draftIds[0])).status, 'pending');
  await remember(await tool('get_draft_batch', { batchId: a.batchId }));
  assert.equal((await tool('get_draft_batch', { batchId: b.batchId })).status, 'pending');
  const update = async (batchId: string) => {
    const { id, revision } = (await web('GET', '/api/library/drafts/' + batchId)).drafts[0];
    return tool('update_drafts', { batchId, requestId: randomUUID(), changes: [{ id, revision, back: 'Edited' }] });
  };
  await remember(await update(a.batchId));
  assert.equal((await update(b.batchId)).status, 'pending');
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: { ...policy.rights, submit: 'ask' } });
  const append = (batchId: string) => tool('submit_drafts', { requestId: randomUUID(), batchId, drafts: [{ front: 'Next' }] });
  await remember(await append(a.batchId));
  assert.equal((await append(b.batchId)).status, 'pending');
  await remember(await batch('C'));
  assert.equal((await batch('D')).status, 'pending');
});

test('only replacing a draft image invalidates an old edit', async (t) => {
  const { tool, web, policy } = await setup(t, chatgpt, website().openImage);
  await web('PATCH', '/api/connections/permissions', {
    ...policy, rights: { ...policy.rights, images: 'allow', manageDrafts: 'allow' },
  });
  const { batchId, draftIds: [draftId] } = await tool('submit_drafts', {
    requestId: randomUUID(), newStackName: 'Birds', drafts: [{ front: 'Owl' }],
  });
  const path = '/api/library/drafts/' + batchId;
  const read = async () => (await web('GET', path)).drafts[0];
  const add = () => tool('add_images', {
    requestId: randomUUID(), images: [{ draftId, side: 'front', replace: true, url: shownUrl }],
  });
  const attach = () => tool('attach_image', { requestId: randomUUID(), batchId, draftId, side: 'front', data: PIXEL.toString('base64') });
  const initial = await read();
  await add();
  assert.equal((await read()).revision, initial.revision);
  for (const replace of [add, attach]) {
    const old = await read();
    await replace();
    const current = await read();
    assert.notEqual(current.frontImageId, old.frontImageId);
    assert.equal(current.revision, old.revision + 1);
    await web('PATCH', path + '/items/' + draftId, { frontImageId: null, revision: old.revision }, 409);
    assert.equal((await read()).frontImageId, current.frontImageId);
  }
});

test('downloads keep only committed files', async (t) => {
  const { openImage } = website();
  const { tool, web, handle, dataDir, stackId, policy, conn } = await setup(t, chatgpt, openImage);
  await web('PATCH', '/api/connections/permissions', {
    ...policy, rights: { ...policy.rights, images: 'allow', edit: 'allow' },
  });
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Owl' }, 201);
  const local = { ...config, dataDir };
  const services = { handle, config: local, boards: new DraftBoards(handle.db, local, handle.transaction), openImage };
  const grant = await connection(handle.db, conn);
  const files = () => readdirSync(join(dataDir, 'media'));
  const backup = () => createBackup(handle, dataDir, join(dataDir, 'backups'));
  const images = [
    { cardId: id, side: 'front', url: shownUrl, replace: true },
    { cardId: id, side: 'back', url: hiddenUrl, replace: true },
  ];
  const add = (signal?: AbortSignal) =>
    call(services, grant, 'add_images', { requestId: randomUUID(), images }, false, undefined, signal);

  // Stop just before the second transaction, after all file writes.
  const beforeSave = (work: () => Promise<void>) => {
    const transaction = handle.transaction;
    let pass = 0;
    handle.transaction = async (fn) => {
      if (++pass === 2) {
        handle.transaction = transaction;
        await work();
      }
      return transaction(fn);
    };
  };
  beforeSave(async () => {
    assert.equal(handle.sqlite.isTransaction, false);
    assert.equal(files().length, 2);
    assert.equal((await runCleanup(handle, local)).files, 0);
    assert.equal((await backup()).counts.images, 0);
    // Allow still respects the image that the user chose during the download.
    await tool('attach_image', { requestId: randomUUID(), cardId: id, side: 'back', data: PIXEL.toString('base64') });
  });
  const reply = await add();
  assert.ok('result' in reply);
  assert.partialDeepStrictEqual(reply.result, { added: 1, failed: [{ side: 'back' }] });
  const kept = files();
  assert.equal(kept.length, 2);
  const saved = await backup();
  assert.equal(saved.counts.images, 2);
  assert.equal(saved.missingMedia, 0);

  const stop = new AbortController();
  beforeSave(async () => {
    assert.equal(files().length, 4);
    stop.abort();
  });
  await assert.rejects(add(stop.signal), { name: 'AbortError' });
  assert.deepEqual(files(), kept);

  handle.sqlite.exec("CREATE TRIGGER refuse BEFORE UPDATE ON cards BEGIN SELECT RAISE(ABORT, 'save failed'); END");
  await assert.rejects(add(), (err: Error) => err.cause instanceof Error && err.cause.message === 'save failed');
  assert.deepEqual(files(), kept);
  assert.equal(handle.sqlite.prepare('SELECT id FROM media').all().length, 2);
});

test('an approved request finishes when the user closes the page', async (t) => {
  const { site, openImage } = website();
  const { app, handle, tool, web, stackId } = await setup(t, { ...chatgpt }, openImage);
  const { id } = await web('POST', '/api/cards', { stackId, front: 'Robin' }, 201);
  const ask = await tool('add_images', { requestId: randomUUID(), images: [{ cardId: id, side: 'front', url: 'https://birds.example/good.png' }] });
  let go!: () => void;
  site.wait = new Promise((resolve) => (go = resolve));
  const page = new AbortController();
  const cookie = SESSION_COOKIE_NAME + '=' + (await createSession(handle.db, config, 'owner')).rawToken;
  const closed = Promise.resolve(
    app.request('/api/approvals/' + ask.approvalId, { method: 'POST', headers: { ...json, cookie }, body: JSON.stringify({ allow: true }), signal: page.signal }),
  ).catch(() => {});
  while (!site.asked.length) await new Promise((r) => setTimeout(r, 2));
  page.abort();
  go();
  await closed;
  assert.equal((await tool('get_request_status', { approvalId: ask.approvalId })).added, 1);
});

test('no-op MCP write tools record no History line while keeping activityId and libraryRevision', async (t) => {
  const { openImage } = website();
  const { tool, web, stackId, policy } = await setup(t, { ...chatgpt }, openImage);
  const allAllow = Object.fromEntries(Object.keys(policy.rights).map((k) => [k, 'allow']));
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: allAllow });

  const { id: cardId } = await web('POST', '/api/cards', { stackId, front: 'Unchanged', back: 'Same' }, 201);
  const { presets } = await tool('list_presets');
  const def = presets[0];
  const { batchId, draftIds } = await tool('submit_drafts', { requestId: randomUUID(), stackId, drafts: [{ front: 'Draft 1' }] });
  const before = (await tool('list_changes')).changes as any[];
  let rev = (await web('GET', '/api/stacks')).libraryRevision;

  const checkNoOp = async (name: string, args: object, updatesRev = true) => {
    const res = await tool(name, { requestId: randomUUID(), ...args });
    assert.ok(typeof res.activityId === 'string' && res.activityId.length > 0, `${name} returns activityId`);
    const after = (await tool('list_changes')).changes as any[];
    assert.equal(after.length, before.length, `${name} recorded no History line`);
    const nextRev = (await web('GET', '/api/stacks')).libraryRevision;
    if (updatesRev) assert.notEqual(nextRev, rev, `${name} updated libraryRevision`);
    rev = nextRev;
  };

  await checkNoOp('edit_cards', { cards: [{ id: cardId, front: 'Unchanged', back: 'Same' }] });
  await checkNoOp('move_cards', { cardIds: [cardId], stackId });
  await checkNoOp('set_suspension', { cardIds: [cardId], suspended: false });
  await checkNoOp('update_preset', { presetId: def.id, options: { newPerDay: def.newPerDay, reviewsPerDay: def.reviewsPerDay } });
  await checkNoOp('set_stack_options', { stackId, options: { presetId: def.id, newLimit: null } });
  await checkNoOp('add_images', { images: [{ cardId, side: 'front', url: 'https://birds.example/missing.png' }] });
  await checkNoOp('add_images', { images: [{ draftId: draftIds[0], side: 'front', url: 'https://birds.example/missing.png' }] });
  assert.ok(batchId);
});

test('MCP import_cards keeps Imported in History after cards are permanently deleted', async (t) => {
  const { tool, web, stackId, policy } = await setup(t);
  const allAllow = Object.fromEntries(Object.keys(policy.rights).map((k) => [k, 'allow']));
  await web('PATCH', '/api/connections/permissions', { ...policy, rights: allAllow });

  const content = JSON.stringify({ cards: [{ front: 'Secret MCP import', back: 'x' }] });
  const { previewId } = await tool('preview_import', { stackId, format: 'json', content });
  const res = await tool('import_cards', { requestId: randomUUID(), stackId, format: 'json', content, previewId });
  assert.equal(res.imported, 1);

  const cards = (await web('GET', '/api/cards?stackId=' + stackId)).cards;
  await web('DELETE', '/api/cards/' + cards[0].id);
  const bin = (await web('GET', '/api/library/trash')).events[0].id;
  await web('DELETE', '/api/library/trash/' + bin, undefined, 200, { 'X-Confirm-Delete': bin });
  const summaries = (await tool('list_changes')).changes.map((c: any) => c.summary);
  assert.ok(summaries.some((s: string) => s.startsWith('Imported 1 card to ')), JSON.stringify(summaries));
});

test('get_forecast matches get_stats, and get_image reads outside the transaction and replays after approval', async (t) => {
  const { handle, tool, rpc, web, stackId, hidden, policy } = await setup(t);
  const { id: c1 } = await web('POST', '/api/cards', { stackId, front: 'Due soon', back: '1' }, 201);
  const { id: c2 } = await web('POST', '/api/cards', { stackId: hidden, front: 'Other stack', back: '2' }, 201);
  await web('POST', '/api/study/review', { cardId: c1, rating: 4 });
  await web('POST', '/api/study/review', { cardId: c2, rating: 3 });

  // Forecast matches learningStats for both account-wide and single-stack queries.
  assert.deepEqual((await tool('get_forecast')).forecast, (await tool('get_stats')).forecast);
  assert.deepEqual((await tool('get_forecast', { stackId })).forecast, (await tool('get_stats', { stackId })).forecast);

  // Attach an image, then verify get_image reads outside the transaction.
  const allowAll = Object.fromEntries(Object.keys(policy.rights).map((k) => [k, 'allow']));
  const rev1 = await web('PATCH', '/api/connections/permissions', { ...policy, rights: allowAll });
  await tool('attach_image', { requestId: randomUUID(), cardId: c1, side: 'front', data: PIXEL.toString('base64') });

  const origTx = handle.transaction;
  let txCount = 0;
  let sawOutsideTx = false;
  handle.transaction = async (fn) => {
    txCount++;
    if (txCount === 2) sawOutsideTx = !handle.sqlite.isTransaction;
    return origTx(fn);
  };
  try {
    const res = await rpc('tools/call', { name: 'get_image', arguments: { cardId: c1, side: 'front' } });
    assert.equal(res.result.content[0].data, PIXEL.toString('base64'));
    assert.equal(txCount, 2, 'get_image loads the file between two transactions');
    assert.equal(sawOutsideTx, true, 'file read runs outside any transaction');
  } finally {
    handle.transaction = origTx;
  }

  // With library = ask, get_image works through approval and get_request_status replay.
  await web('PATCH', '/api/connections/permissions', { revision: rev1.revision, rights: { ...rev1.rights, library: 'ask' } });
  const pending = await tool('get_image', { cardId: c1, side: 'front' });
  assert.equal(pending.status, 'pending');
  await web('POST', '/api/approvals/' + pending.approvalId, { allow: true });
  const replayed = await rpc('tools/call', { name: 'get_request_status', arguments: { approvalId: pending.approvalId } });
  assert.equal(replayed.result.content[0].data, PIXEL.toString('base64'));
});
