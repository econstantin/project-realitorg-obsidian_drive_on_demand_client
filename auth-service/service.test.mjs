import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createHandler, serverFor, SCOPE } from './service.mjs';
const config = { publicBaseUrl: 'https://broker.example', clientId: 'fixture-client', clientSecret: 'fixture-secret', accessKey: 'K'.repeat(43), stateKey: Buffer.alloc(32, 7).toString('base64url') };
const transaction = 'T'.repeat(43); const verifier = 'V'.repeat(64);
const challenge = createHash('sha256').update(verifier).digest('base64url');
async function fixture(t) {
  let clock = Date.now(); let used = false; const calls = [];
  let provider = async (_url, req) => {
    calls.push(new URLSearchParams(req.body));
    if (calls.at(-1).get('grant_type') === 'authorization_code') {
      if (used) return Response.json({ error: 'invalid_grant', error_description: 'SECRET' }, { status: 400 });
      used = true;
    }
    return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600, scope: SCOPE });
  };
  const handler = createHandler(config, { now: () => clock, fetch: (...args) => provider(...args) });
  const server = serverFor(handler); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, data, auth = true) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${config.accessKey}` } : {}) }, body: JSON.stringify(data) });
  async function start() { return (await post('/v1/start', { transaction, challenge })).json(); }
  async function callback(extra = 'code=fixture-code') {
    const { authorizationUrl } = await start(); const state = new URL(authorizationUrl).searchParams.get('state');
    const response = await fetch(`${base}/oauth/callback?state=${state}&${extra}`);
    const text = await response.text(); const link = /href="([^"]+)"/.exec(text)?.[1].replaceAll('&amp;', '&');
    return { response, text, ticket: link && new URL(link).searchParams.get('ticket') };
  }
  return { post, start, callback, calls, advance: () => { clock += 600_001; }, provider: fn => { provider = fn; }, base };
}
test('full HTTP start/callback/redeem and Google replay protection', async t => {
  const f = await fixture(t); const start = await f.start(); const url = new URL(start.authorizationUrl);
  assert.equal(url.origin, 'https://accounts.google.com'); assert.equal(url.searchParams.get('scope'), SCOPE); assert.equal(url.searchParams.get('code_challenge'), challenge);
  const cb = await f.callback(); assert.equal(cb.response.status, 200); assert.equal(cb.response.headers.get('cache-control'), 'no-store'); assert.ok(!cb.text.includes('fixture-code'));
  const request = { transaction, verifier, ticket: cb.ticket };
  const result = await f.post('/v1/redeem', request); assert.equal(result.status, 200); assert.equal((await result.json()).refreshToken, 'fixture-refresh');
  assert.equal(f.calls[0].get('client_secret'), 'fixture-secret'); assert.equal(f.calls[0].get('code_verifier'), verifier);
  const replay = await f.post('/v1/redeem', request); assert.deepEqual(await replay.json(), { error: 'invalid_grant' });
});
test('wrong proof, tampering, transaction mismatch and expiry never reach provider', async t => {
  const f = await fixture(t); const { ticket } = await f.callback();
  for (const request of [{ transaction, verifier: 'W'.repeat(64), ticket }, { transaction: 'X'.repeat(43), verifier, ticket }, { transaction, verifier, ticket: 'broken' }]) assert.equal((await f.post('/v1/redeem', request)).status, 400);
  f.advance(); assert.equal((await f.post('/v1/redeem', { transaction, verifier, ticket })).status, 400); assert.equal(f.calls.length, 0);
});
test('denied consent and duplicate callback values are rejected safely', async t => {
  const f = await fixture(t); const denied = await f.callback('error=access_denied');
  assert.deepEqual(await (await f.post('/v1/redeem', { transaction, verifier, ticket: denied.ticket })).json(), { error: 'access_denied' });
  assert.equal((await f.callback('code=a&code=b')).response.status, 400);
  assert.equal((await f.callback('code=a&error=denied')).response.status, 400);
});
test('API requires bearer key, bounded JSON; errors do not echo provider details', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('/v1/start', { transaction, challenge }, false)).status, 401);
  assert.equal((await f.post('/v1/start', { transaction: {}, challenge })).status, 400);
  assert.equal((await f.post('/v1/start', { padding: 'X'.repeat(20_000) })).status, 413);
  f.provider(async () => { throw new Error('fixture-provider-secret'); });
  const response = await f.post('/v1/refresh', { refreshToken: 'fixture-refresh' }); assert.equal(response.status, 502); assert.deepEqual(await response.json(), { error: 'provider_unavailable' });
});
test('refresh supports omitted scope but rejects widened permissions and malformed tokens', async t => {
  const f = await fixture(t);
  f.provider(async () => Response.json({ access_token: 'fixture-access', expires_in: 3600 }));
  assert.deepEqual(await (await f.post('/v1/refresh', { refreshToken: 'fixture-refresh' })).json(), { accessToken: 'fixture-access', expiresIn: 3600 });
  f.provider(async () => Response.json({ access_token: 'fixture-access', expires_in: 3600, scope: SCOPE + ' email' }));
  assert.equal((await f.post('/v1/refresh', { refreshToken: 'fixture-refresh' })).status, 400);
  f.provider(async () => Response.json({ access_token: '', expires_in: 0 }));
  assert.equal((await f.post('/v1/refresh', { refreshToken: 'fixture-refresh' })).status, 400);
});
test('production configuration refuses HTTP, non-origin URLs and weak keys', () => {
  for (const override of [{ publicBaseUrl: 'http://broker.example' }, { publicBaseUrl: 'https://broker.example/path' }, { stateKey: 'short' }, { accessKey: 'short' }]) assert.throws(() => createHandler({ ...config, ...override }));
});

test('malformed provider response and arbitrary error details are safely redacted', async t => {
  const f = await fixture(t);
  for (const data of [null, [], 'fixture-sensitive-body', { access_token: 'fixture-access', expires_in: 100000 }]) {
    f.provider(async () => Response.json(data));
    const response = await f.post('/v1/refresh', { refreshToken: 'fixture-refresh' });
    assert.deepEqual(await response.json(), { error: 'invalid_token_response' });
  }
  f.provider(async () => Response.json({ error: 'fixture-sensitive-error', error_description: 'fixture-sensitive-description' }, { status: 400 }));
  assert.deepEqual(await (await f.post('/v1/refresh', { refreshToken: 'fixture-refresh' })).json(), { error: 'provider_unavailable' });
});
