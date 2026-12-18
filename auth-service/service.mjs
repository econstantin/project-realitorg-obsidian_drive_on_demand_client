import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

export const SCOPE = 'https://www.googleapis.com/auth/drive';
const ID = /^[A-Za-z0-9_-]{43}$/;
const MAX_BODY = 16_384;
const TTL = 600_000;
class Fault extends Error { constructor(code, status = 400) { super(code); this.status = status; } }
const requireValue = (ok, code = 'invalid_request') => { if (!ok) throw new Fault(code); };
const equal = (a, b) => { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export function createHandler(config, { fetch: transport = globalThis.fetch, now = Date.now, allowLocalHttp = false } = {}) {
  const origin = new URL(config.publicBaseUrl);
  if (origin.origin !== config.publicBaseUrl || origin.username || origin.password || (origin.protocol !== 'https:' && !(allowLocalHttp && origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname)))) throw new Error('Invalid PUBLIC_BASE_URL');
  if (!config.clientId || !config.clientSecret || !/^[A-Za-z0-9_-]{43,}$/.test(config.accessKey ?? '')) throw new Error('Invalid OAuth configuration');
  const key = Buffer.from(config.stateKey ?? '', 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== config.stateKey) throw new Error('Invalid STATE_KEY');
  const redirect = `${origin.origin}/oauth/callback`;
  function seal(purpose, value) {
    const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(purpose));
    return Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString('base64url');
  }
  function open(purpose, value) {
    try {
      requireValue(typeof value === 'string' && /^[A-Za-z0-9_-]{1,8192}$/.test(value));
      const bytes = Buffer.from(value, 'base64url');
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAAD(Buffer.from(purpose)); cipher.setAuthTag(bytes.subarray(-16));
      const data = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString());
      requireValue(ID.test(data.transaction) && ID.test(data.challenge) && Number.isFinite(data.exp) && data.exp > now() && data.exp <= now() + TTL);
      return data;
    } catch { throw new Fault('invalid_transaction'); }
  }
  async function token(params, refresh = false) {
    let response;
    try { response = await transport('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }), signal: AbortSignal.timeout(20_000) }); }
    catch { throw new Fault('provider_unavailable', 502); }
    let data;
    try { data = await response.json(); } catch { throw new Fault('provider_unavailable', 502); }
    if (!response.ok) throw new Fault(data?.error === 'invalid_grant' ? 'invalid_grant' : 'provider_unavailable', data?.error === 'invalid_grant' ? 400 : 502);
    requireValue(data !== null && typeof data === 'object' && !Array.isArray(data), 'invalid_token_response');
    requireValue(typeof data.access_token === 'string' && data.access_token.length > 0 && data.access_token.length <= 16384 && Number.isInteger(data.expires_in) && data.expires_in > 0 && data.expires_in <= 86400 && (refresh || (typeof data.refresh_token === 'string' && data.refresh_token.length > 0 && data.refresh_token.length <= 8192)), 'invalid_token_response');
    requireValue((refresh && data.scope === undefined) || (typeof data.scope === 'string' && data.scope.trim().split(/\s+/).every(s => s === SCOPE) && data.scope.trim() === SCOPE), 'invalid_scope');
    return { accessToken: data.access_token, ...(refresh ? {} : { refreshToken: data.refresh_token }), expiresIn: data.expires_in, ...(data.scope === undefined ? {} : { scope: data.scope }) };
  }
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    try {
      const url = new URL(req.url, origin);
      if (req.method === 'GET' && url.pathname === '/health') { json(200, { ok: true }); return; }
      if (req.method === 'GET' && url.pathname === '/oauth/callback') {
        const values = name => url.searchParams.getAll(name);
        requireValue(values('state').length === 1 && ((values('code').length === 1 && values('error').length === 0) || (values('code').length === 0 && values('error').length === 1)));
        const state = open('state', values('state')[0]);
        const code = values('code')[0];
        requireValue(values('code').length === 0 || (typeof code === 'string' && code.length > 0 && code.length <= 4096));
        const ticket = seal('ticket', { ...state, ...(code ? { code } : { denied: true }) });
        const link = `obsidian://drive-on-demand-auth?${new URLSearchParams({ transaction: state.transaction, ticket })}`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Return to Obsidian</title></head><body><p>Authorization response received. Return to the vault where you started connecting.</p><a href="${link.replaceAll('&', '&amp;')}">Return to Obsidian</a></body></html>`); return;
      }
      if (req.method !== 'POST' || !['/v1/start', '/v1/redeem', '/v1/refresh'].includes(url.pathname)) { json(404, { error: 'not_found' }); return; }
      if (!equal(req.headers.authorization ?? '', `Bearer ${config.accessKey}`)) throw new Fault('unauthorized', 401);
      requireValue(req.headers['content-type']?.split(';')[0].trim() === 'application/json');
      let text = '';
      for await (const chunk of req) { text += chunk.toString(); if (Buffer.byteLength(text) > MAX_BODY) throw new Fault('request_too_large', 413); }
      let data; try { data = JSON.parse(text); } catch { throw new Fault('invalid_request'); }
      requireValue(data && typeof data === 'object' && !Array.isArray(data));
      const allowed = url.pathname === '/v1/start' ? ['transaction', 'challenge', 'language'] : url.pathname === '/v1/redeem' ? ['transaction', 'ticket', 'verifier'] : ['refreshToken'];
      requireValue(Object.keys(data).every(name => allowed.includes(name)));
      if (url.pathname === '/v1/start') {
        requireValue(ID.test(data.transaction) && ID.test(data.challenge));
        requireValue(data.language === undefined || (typeof data.language === 'string' && /^[a-zA-Z-]{2,20}$/.test(data.language)));
        const expiresAt = now() + TTL;
        const state = seal('state', { transaction: data.transaction, challenge: data.challenge, exp: expiresAt });
        const params = new URLSearchParams({ client_id: config.clientId, redirect_uri: redirect, scope: SCOPE, response_type: 'code', access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state, code_challenge: data.challenge, code_challenge_method: 'S256' });
        if (data.language) params.set('hl', data.language);
        json(200, { authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params}`, expiresAt }); return;
      }
      if (url.pathname === '/v1/redeem') {
        const ticket = open('ticket', data.ticket);
        requireValue(ID.test(data.transaction) && ticket.transaction === data.transaction && typeof data.verifier === 'string' && /^[A-Za-z0-9._~-]{43,128}$/.test(data.verifier), 'invalid_transaction');
        requireValue(equal(createHash('sha256').update(data.verifier).digest('base64url'), ticket.challenge), 'invalid_transaction');
        if (ticket.denied) throw new Fault('access_denied');
        requireValue(typeof ticket.code === 'string' && ticket.code.length > 0, 'invalid_transaction');
        json(200, await token({ grant_type: 'authorization_code', code: ticket.code, code_verifier: data.verifier, redirect_uri: redirect })); return;
      }
      requireValue(typeof data.refreshToken === 'string' && data.refreshToken.length > 0 && data.refreshToken.length <= 8192);
      json(200, await token({ grant_type: 'refresh_token', refresh_token: data.refreshToken }, true));
    } catch (error) { json(error instanceof Fault ? error.status : 500, { error: error instanceof Fault ? error.message : 'internal_error' }); }
  };
}

export function serverFor(handler) {
  const server = createServer(handler);
  server.requestTimeout = 30_000; server.headersTimeout = 10_000; server.timeout = 30_000; server.maxHeadersCount = 50;
  return server;
}
