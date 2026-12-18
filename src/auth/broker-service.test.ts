import { it, expect, vi } from 'vitest';
// Test-only native transport mirrors Obsidian requestUrl without webview CORS.
import { request as nodeRequest } from 'node:http';
import { BrokerGoogleConnect, refreshBrokerToken } from './broker-connect';
import { createHandler, serverFor } from '../../auth-service/service.mjs';
import { DRIVE_SCOPE } from './drive-permissions';
import type { HttpFn, HttpRequest } from '../http';

it('completes cold-launch plugin auth and refresh through the real service HTTP boundary', async () => {
  const localFetch = (url: string, init: { method?: string; headers?: Record<string, string>; body?: string | ArrayBuffer } = {}) => new Promise<{ status: number; text(): Promise<string> }>((resolve, reject) => {
    const request = nodeRequest(url, { method: init.method, headers: init.headers }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { text += chunk; });
      response.on('end', () => { resolve({ status: response.statusCode ?? 500, text: async () => text }); });
      response.on('error', reject);
    });
    request.on('error', reject);
    if (typeof init.body === 'string') request.write(init.body);
    request.end();
  });
  const config = { url: 'https://broker.example', accessKey: 'K'.repeat(43) };
  const providerRequests: URLSearchParams[] = [];
  let consumed = false;
  const provider: typeof fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (!(init?.body instanceof URLSearchParams)) throw new Error('Expected form body');
    const body = new URLSearchParams(init.body.toString());
    providerRequests.push(body);
    if (body.get('grant_type') === 'authorization_code') {
      if (consumed) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      consumed = true;
    }
    return new Response(JSON.stringify({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600, scope: DRIVE_SCOPE }), { status: 200 });
  });
  const handler = createHandler({ publicBaseUrl: config.url, accessKey: config.accessKey,
    clientId: 'fixture-client', clientSecret: 'fixture-server-only-secret', stateKey: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc' },
  { fetch: provider });
  const server = serverFor(handler);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback address');
    const base = `http://127.0.0.1:${address.port}`;
    const requests: HttpRequest[] = [];
    const http: HttpFn = async request => {
      requests.push(request);
      const logical = new URL(request.url);
      expect(logical.origin).toBe(config.url);
      const response = await localFetch(`${base}${logical.pathname}`, { method: request.method, headers: request.headers, body: request.body });
      const text = await response.text();
      return { status: response.status, text, json: <T>() => JSON.parse(text) as T };
    };
    let pending: Record<string, unknown> = {};
    const store = { load: async () => structuredClone(pending), save: async (value: Record<string, unknown>) => { pending = structuredClone(value); } };
    const save = vi.fn(async () => {});
    let opened = '';
    const options = { config: () => config, http, pending: store, save, openBrowser: (url: string) => { opened = url; } };
    const first = new BrokerGoogleConnect(options);
    await first.start();
    const savedProof = structuredClone(pending);
    const consent = new URL(opened);
    expect(consent.searchParams.get('code_challenge_method')).toBe('S256');
    expect(consent.searchParams.get('redirect_uri')).toBe(`${config.url}/oauth/callback`);
    expect(opened).not.toContain('fixture-server-only-secret');
    const callback = await localFetch(`${base}/oauth/callback?${new URLSearchParams({ state: consent.searchParams.get('state') ?? '', code: 'fixture-google-code' })}`);
    const page = await callback.text();
    const href = /href="([^"]+)"/.exec(page)?.[1].replaceAll('&amp;', '&');
    if (!href) throw new Error('Missing Obsidian return link');
    expect(href).not.toContain('fixture-google-code');
    expect(href).not.toContain('fixture-server-only-secret');
    const link = new URL(href);
    const params = { transaction: link.searchParams.get('transaction') ?? '', ticket: link.searchParams.get('ticket') ?? '' };
    first.suspend(); // Obsidian was terminated while Safari completed consent.
    const restarted = new BrokerGoogleConnect(options);
    expect(await restarted.complete(params)).toBe(true);
    expect(save).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledWith({ accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresIn: 3600, scope: DRIVE_SCOPE }, expect.any(Function));
    expect(providerRequests[0].get('code_verifier')).toBe(savedProof.verifier);
    expect(providerRequests[0].get('client_secret')).toBe('fixture-server-only-secret');
    expect(pending).toEqual({});
    expect(await refreshBrokerToken(http, config, 'fixture-refresh')).toEqual({ accessToken: 'fixture-access', expiresIn: 3600, scope: DRIVE_SCOPE });
    expect(providerRequests[1].get('grant_type')).toBe('refresh_token');
    expect(JSON.stringify(requests)).not.toContain('fixture-server-only-secret');
    // Even restoring a stale local transaction cannot redeem Google's consumed code.
    await store.save(savedProof);
    await expect(new BrokerGoogleConnect(options).complete(params)).rejects.toThrow('invalid_grant');
    expect(save).toHaveBeenCalledOnce();
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => { server.close(() => { resolve(); }); });
  }
});
