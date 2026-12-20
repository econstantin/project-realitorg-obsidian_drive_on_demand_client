// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { get } from 'node:http';
import { DesktopAuth } from './oauth';
import type { Http, HttpRequest } from '../lab/google-drive';
function getCallback(url: string): Promise<{ status: number }> {
  return new Promise((resolve, reject) => { get(url, response => { response.resume(); resolve({ status: response.statusCode ?? 0 }); }).on('error', reject); });
}
function fixture(owner = 'test-account', scope = 'https://www.googleapis.com/auth/drive') {
  const storage = new Map<string, unknown>(); const calls: HttpRequest[] = [];
  const http: Http = async request => { calls.push(request); return { status: 200, arrayBuffer: new ArrayBuffer(0), json: request.url.includes('/token')
    ? { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 3600, scope }
    : { user: { permissionId: owner } } }; };
  return { storage, calls, http, local: { loadLocalStorage: (key: string) => storage.get(key), saveLocalStorage: (key: string, value: unknown) => { storage.set(key, value); } } };
}
describe('fresh desktop PKCE/state authentication', () => {
  it('rejects wrong state, exchanges only a valid callback and stores credentials device-locally', async () => {
    const f = fixture(); const auth = new DesktopAuth(f.local, f.http, async value => {
      const url = new URL(value); expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.has('code_verifier')).toBe(false);
      const callback = url.searchParams.get('redirect_uri')!;
      expect((await getCallback(`${callback}?state=wrong&code=wrong`)).status).toBe(403);
      expect((await getCallback(`${callback}?state=${url.searchParams.get('state')}&code=valid`)).status).toBe(200);
    });
    auth.setClient({ clientId: '123-test.apps.googleusercontent.com' }); await auth.connect();
    expect(await auth.accessToken()).toBe('synthetic-access'); expect(auth.accountId()).toBe('test-account');
    const body = new URLSearchParams(f.calls.find(call => call.url.includes('/token'))!.body as string);
    expect(body.get('code_verifier')?.length).toBe(43); auth.stop();
  });
  it('rejects insufficient scope without accepting credentials', async () => {
    const f = fixture('test-account', 'other-scope'); const auth = new DesktopAuth(f.local, f.http, async value => {
      const url = new URL(value); await getCallback(`${url.searchParams.get('redirect_uri')}?state=${url.searchParams.get('state')}&code=valid`);
    });
    auth.setClient({ clientId: '123-test.apps.googleusercontent.com' }); await expect(auth.connect()).rejects.toThrow('scope');
    expect(auth.connected()).toBe(false); auth.stop();
  });
  it('preserves account binding and rejects a different account', async () => {
    const f = fixture('other-account'); f.storage.set('drive-on-demand-v2-lab:account', 'bound-account');
    const auth = new DesktopAuth(f.local, f.http, async value => { const url = new URL(value); await getCallback(`${url.searchParams.get('redirect_uri')}?state=${url.searchParams.get('state')}&code=valid`); });
    auth.setClient({ clientId: '123-test.apps.googleusercontent.com' }); await expect(auth.connect()).rejects.toThrow('already bound');
    expect(auth.connected()).toBe(false); auth.stop();
  });  it('does not resurrect credentials when disconnect races a refresh', async () => {
    const f = fixture(); let clock = 0; let release!: () => void; let entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }); const reached = new Promise<void>(resolve => { entered = resolve; });
    const http: Http = async request => {
      if (request.url.includes('/token') && new URLSearchParams(request.body as string).get('grant_type') === 'refresh_token') { entered(); await held; }
      return f.http(request);
    };
    const auth = new DesktopAuth(f.local, http, async value => { const url = new URL(value); await getCallback(`${url.searchParams.get('redirect_uri')}?state=${url.searchParams.get('state')}&code=valid`); }, () => clock);
    auth.setClient({ clientId: '123-test.apps.googleusercontent.com' }); await auth.connect(); clock = 4_000_000;
    const refresh = auth.accessToken(); await reached; auth.disconnect(); release();
    await expect(refresh).rejects.toThrow('changed during refresh'); expect(auth.connected()).toBe(false); auth.stop();
  });

});
