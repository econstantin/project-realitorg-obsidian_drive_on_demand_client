import { describe, it, expect, vi } from 'vitest';
import { BrokerGoogleConnect, refreshBrokerToken, validateBrokerConfig } from './broker-connect';
import { DRIVE_SCOPE } from './drive-permissions';
import type { HttpRequest, HttpResponse } from '../http';

const config = { url: 'https://broker.example', accessKey: 'k'.repeat(43) };
function response(status: number, value: unknown): HttpResponse {
  return { status, text: JSON.stringify(value), json: <T>() => value as T };
}
function fixture() {
  let pending: Record<string, unknown> = {};
  let now = 1000;
  const store = { load: async () => structuredClone(pending), save: vi.fn(async (value: Record<string, unknown>) => { pending = structuredClone(value); }) };
  const save = vi.fn(async () => {});
  const browser = vi.fn();
  const http = vi.fn(async (req: HttpRequest) => {
    if (req.url.endsWith('/v1/start')) {
      const body = JSON.parse(req.body as string) as { challenge: string };
      return response(200, { authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        scope: DRIVE_SCOPE, code_challenge: body.challenge, code_challenge_method: 'S256', redirect_uri: `${config.url}/oauth/callback`,
      })}` });
    }
    return response(200, { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresIn: 3600, scope: DRIVE_SCOPE });
  });
  const options = { http, config: () => config, pending: store, save, openBrowser: browser, now: () => now };
  const connect = new BrokerGoogleConnect(options);
  return { connect, options, store, save, browser, http, pending: () => pending, setNow: (value: number) => { now = value; },
    params: () => ({ transaction: String(pending.transaction), ticket: 'opaque-fixture-ticket' }) };
}

describe('broker connection', () => {
  it('persists proof before opening Google and completes through the existing token transaction', async () => {
    const f = fixture();
    f.browser.mockImplementation(() => { expect(f.pending().verifier).toHaveLength(64); });
    await f.connect.start();
    expect(f.browser).toHaveBeenCalledOnce();
    const params = f.params();
    expect(await f.connect.complete(params)).toBe(true);
    expect(f.save).toHaveBeenCalledWith({ accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresIn: 3600, scope: DRIVE_SCOPE }, expect.any(Function));
    expect(f.pending()).toEqual({});
    expect(await f.connect.complete(params)).toBe(false);
    expect(f.save).toHaveBeenCalledOnce();
  });
  it('survives process restart without sharing pending proof in a vault file', async () => {
    const f = fixture(); await f.connect.start(); f.connect.suspend();
    const restarted = new BrokerGoogleConnect(f.options);
    expect(await restarted.complete(f.params())).toBe(true);
  });
  it.each(['wrong transaction', 'expired', 'wrong service', 'missing proof'])('ignores a callback with %s', async reason => {
    const f = fixture(); await f.connect.start();
    const params = f.params();
    if (reason === 'wrong transaction') params.transaction = 'z'.repeat(43);
    if (reason === 'expired') f.setNow(601001);
    if (reason === 'wrong service') await f.store.save({ ...f.pending(), url: 'https://different.example' });
    if (reason === 'missing proof') await f.store.save({ ...f.pending(), verifier: '' });
    expect(await f.connect.complete(params)).toBe(false);
    expect(f.save).not.toHaveBeenCalled(); expect(f.http).toHaveBeenCalledTimes(1);
  });
  it('refuses to open a browser if device persistence fails', async () => {
    const f = fixture(); f.store.save.mockRejectedValue(new Error('disk full'));
    await expect(f.connect.start()).rejects.toThrow('disk full'); expect(f.browser).not.toHaveBeenCalled();
  });
  it('prevents a cancelled response from committing credentials', async () => {
    const f = fixture(); await f.connect.start();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let begun!: () => void; const started = new Promise<void>(resolve => { begun = resolve; });
    f.http.mockImplementationOnce(async () => { begun(); await blocked; return response(200, { accessToken: 'fixture', refreshToken: 'fixture', expiresIn: 3600, scope: DRIVE_SCOPE }); });
    const completing = f.connect.complete(f.params()); await started;
    await f.connect.cancel(); release();
    expect(await completing).toBe(false); expect(f.save).not.toHaveBeenCalled();
  });
  it('invalidates a process that unloads during token exchange but preserves pending proof', async () => {
    const f = fixture(); await f.connect.start();
    f.http.mockImplementationOnce(async () => { f.connect.suspend(); return response(200, { accessToken: 'fixture', refreshToken: 'fixture', expiresIn: 3600, scope: DRIVE_SCOPE }); });
    expect(await f.connect.complete(f.params())).toBe(false); expect(f.save).not.toHaveBeenCalled();
    expect(f.pending().verifier).toBeTruthy();
  });
  it('only the most recent overlapping start opens the browser', async () => {
    const f = fixture(); await Promise.all([f.connect.start(), f.connect.start()]);
    expect(f.browser).toHaveBeenCalledOnce();
  });
  it('does not accept concurrent callbacks twice', async () => {
    const f = fixture(); await f.connect.start(); const params = f.params();
    expect(await Promise.all([f.connect.complete(params), f.connect.complete(params)])).toEqual([true, false]);
    expect(f.save).toHaveBeenCalledOnce();
  });
  it.each([{}, { accessToken: 'fixture', refreshToken: 'fixture', expiresIn: 3600, scope: 'https://www.googleapis.com/auth/drive.file' },
    { accessToken: 'fixture', refreshToken: '', expiresIn: 3600, scope: DRIVE_SCOPE },
    { accessToken: 'fixture', refreshToken: 'fixture', expiresIn: -1, scope: DRIVE_SCOPE }])('rejects invalid token response %j', async value => {
    const f = fixture(); await f.connect.start(); f.http.mockResolvedValueOnce(response(200, value));
    await expect(f.connect.complete(f.params())).rejects.toThrow(); expect(f.save).not.toHaveBeenCalled();
  });
  it('never displays provider response details', async () => {
    const http = vi.fn(async () => response(502, { error: 'sensitive-provider-body' }));
    await expect(refreshBrokerToken(http, config, 'fixture-refresh')).rejects.toThrow('Authentication service request failed (502)');
  });
  it('preserves the invalid_grant reconnect signal', async () => {
    await expect(refreshBrokerToken(async () => response(400, { error: 'invalid_grant' }), config, 'fixture')).rejects.toThrow('invalid_grant');
  });
  it('does not expose refresh tokens in the request URL', async () => {
    const f = fixture(); await refreshBrokerToken(f.http, config, 'fixture-refresh');
    expect(f.http.mock.calls[0][0]).toMatchObject({ url: `${config.url}/v1/refresh`, headers: { Authorization: `Bearer ${config.accessKey}` }, body: JSON.stringify({ refreshToken: 'fixture-refresh' }) });
  });
  it.each(['http://broker.example', 'https://user:pass@broker.example', 'https://broker.example/path', 'https://broker.example/?q=1', 'https://broker.example/#x'])('rejects unsafe service origin %s', url => {
    expect(() => validateBrokerConfig({ ...config, url })).toThrow();
  });
  it('refuses an intermediary redirect to a fake Google login', async () => {
    const f = fixture(); f.http.mockResolvedValueOnce(response(200, { authorizationUrl: 'https://fake.example' }));
    await expect(f.connect.start()).rejects.toThrow('unexpected Google consent'); expect(f.browser).not.toHaveBeenCalled();
  });
});
