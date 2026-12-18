import { describe, it, expect, vi } from 'vitest';
import { ObsidianDriveAuth } from './drive-auth';
import { TokenStore, type PersistAdapter } from './token-store';
import type { HttpFn, HttpResponse } from '../http';

function memoryStore(): TokenStore {
  const raw: Record<string, unknown> = {};
  const adapter: PersistAdapter = {
    async load() { return raw; },
    async save(d) { Object.assign(raw, d); },
  };
  return new TokenStore(adapter);
}

function jsonResponse(status: number, body: unknown): HttpResponse {
  const text = JSON.stringify(body);
  return { status, text, json: <T>() => JSON.parse(text) as T };
}

const DEVICE = { clientId: 'dev-id', clientSecret: 'dev-secret' };

describe('broker token refresh dispatch', () => {
  it('blocks background refresh until legacy credentials and tokens finish moving', async () => {
    const store = memoryStore(); const http = vi.fn<HttpFn>(async () => jsonResponse(200, { access_token: 'fixture-access', expires_in: 3600 }));
    const auth = new ObsidianDriveAuth({ store, http, deviceCredentials: DEVICE });
    let release!: () => void; let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const importing = auth.importStoredSession(async () => {
      await store.setRefresh('fixture-refresh', 'device'); entered();
      await new Promise<void>(resolve => { release = resolve; });
    });
    await started; const reading = auth.getAccessToken();
    await Promise.resolve(); expect(http).not.toHaveBeenCalled();
    release(); await importing; expect(await reading).toBe('fixture-access');
  });
  it('invalidates a migration before disconnect clears the session', async () => {
    const store = memoryStore(); const auth = new ObsidianDriveAuth({ store, http: vi.fn<HttpFn>(), deviceCredentials: DEVICE });
    let release!: () => void; let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const importing = auth.importStoredSession(async current => {
      entered(); await new Promise<void>(resolve => { release = resolve; });
      expect(current()).toBe(false);
    });
    await started; const disconnecting = auth.disconnect(); release();
    await expect(importing).rejects.toThrow('cancelled'); await disconnecting;
    expect(await store.getRefresh()).toBeNull();
  });
  it('refreshes broker tokens only through the broker even with desktop credentials configured', async () => {
    const store = memoryStore(); await store.setRefresh('fixture-refresh', 'broker', 'https://www.googleapis.com/auth/drive');
    const http = vi.fn<HttpFn>();
    const brokerRefresh = vi.fn(async () => ({ accessToken: 'fixture-access', expiresIn: 3600 }));
    const auth = new ObsidianDriveAuth({ store, http, brokerRefresh, deviceCredentials: DEVICE, byoCredentials: () => DEVICE, requiredScope: 'https://www.googleapis.com/auth/drive' });
    expect(await auth.getAccessToken()).toBe('fixture-access'); expect(http).not.toHaveBeenCalled();
    expect(brokerRefresh).toHaveBeenCalledWith('fixture-refresh');
  });
  it('retains a broker refresh token during an intermediary outage', async () => {
    const store = memoryStore(); await store.setRefresh('fixture-refresh', 'broker');
    const auth = new ObsidianDriveAuth({ store, http: vi.fn<HttpFn>(), deviceCredentials: DEVICE,
      brokerRefresh: async () => { throw new Error('Authentication service request failed (502)'); } });
    await expect(auth.getAccessToken()).rejects.toThrow('502'); expect(await store.getRefresh()).toBe('fixture-refresh');
  });
  it('forgets a revoked broker token while preserving the reconnect signal', async () => {
    const store = memoryStore(); await store.setRefresh('fixture-refresh', 'broker');
    const auth = new ObsidianDriveAuth({ store, http: vi.fn<HttpFn>(), deviceCredentials: DEVICE,
      brokerRefresh: async () => { throw new Error('Google token invalid_grant'); } });
    await expect(auth.getAccessToken()).rejects.toThrow('NEED_INTERACTIVE_AUTH'); expect(await store.getRefresh()).toBeNull();
  });
});

function sentParams(http: HttpFn): URLSearchParams {
  const call = (http as unknown as { mock: { calls: Array<[{ url: string; body: string }]> } }).mock.calls[0][0];
  expect(call.url).toBe('https://oauth2.googleapis.com/token');
  return new URLSearchParams(call.body);
}

describe('ObsidianDriveAuth', () => {
  it('waits for an in-flight token save before completing disconnect, without restoring authentication', async () => {
    let data: Record<string, unknown> = {};
    let release!: () => void;
    let begun!: () => void;
    let firstLoad = true;
    const started = new Promise<void>((r) => { begun = r; });
    const store = new TokenStore({
      async load() {
        if (firstLoad) { firstLoad = false; begun(); await new Promise<void>((r) => { release = r; }); }
        return data;
      },
      async save(d) { data = { ...d }; },
    });
    const auth = new ObsidianDriveAuth({ store, http: vi.fn<HttpFn>(), deviceCredentials: DEVICE });
    const connecting = auth.setRefresh('fixture-refresh', 'device');
    await started;
    const disconnecting = auth.disconnect();
    release();
    const result = await Promise.allSettled([connecting, disconnecting]);
    expect(result[1].status).toBe('fulfilled');
    expect(await auth.isConnected()).toBe(false);
    expect(data.rt).toBeUndefined();
  });

  it('does not expose or cache an access token until its account has been verified', async () => {
    const store = memoryStore(); await store.setRefresh('fixture-refresh', 'device');
    const validateAccessToken = vi.fn(async () => { throw new Error('account mismatch'); });
    const opts = { store, deviceCredentials: DEVICE, validateAccessToken,
      http: vi.fn(async () => jsonResponse(200, { access_token: 'fixture-access', expires_in: 3600 })) };
    const auth = new ObsidianDriveAuth(opts);
    await expect(auth.getAccessToken()).rejects.toThrow('account mismatch');
    await expect(auth.getAccessToken()).rejects.toThrow('account mismatch');
    expect(validateAccessToken).toHaveBeenCalledTimes(2);
    expect(await store.getRefresh()).toBe('fixture-refresh');
  });

  it('does not save a newly connected account before identity verification succeeds', async () => {
    const store = memoryStore();
    const opts = { store, deviceCredentials: DEVICE, http: vi.fn<HttpFn>(),
      validateAccessToken: vi.fn(async () => { throw new Error('account mismatch'); }) };
    const auth = new ObsidianDriveAuth(opts);
    await expect(auth.setRefresh('new-refresh', 'device', 'new-access')).rejects.toThrow('account mismatch');
    expect(await store.getRefresh()).toBeNull();
  });

  it('discards an in-flight refresh when disconnected before it completes', async () => {
    const store = memoryStore(); await store.setRefresh('fixture-refresh', 'device');
    let release!: (response: HttpResponse) => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const http: HttpFn = async () => { started(); return new Promise((resolve) => { release = resolve; }); };
    const auth = new ObsidianDriveAuth({ store, http, deviceCredentials: DEVICE });
    const refreshing = auth.getAccessToken(); await begun; await auth.disconnect();
    release(jsonResponse(200, { access_token: 'stale-access', expires_in: 3600 }));
    await expect(refreshing).rejects.toThrow('NEED_INTERACTIVE_AUTH');
    await expect(auth.getAccessToken()).rejects.toThrow('NEED_INTERACTIVE_AUTH');
  });

  it('throws NEED_INTERACTIVE_AUTH without a refresh token', async () => {
    const auth = new ObsidianDriveAuth({ http: vi.fn<HttpFn>(), store: memoryStore(), deviceCredentials: DEVICE });
    await expect(auth.getAccessToken()).rejects.toThrow('NEED_INTERACTIVE_AUTH');
  });

  it('refreshes a device-issued token directly with Google', async () => {
    const store = memoryStore();
    await store.setRefresh('1//dev', 'device');
    const http = vi.fn(async () => jsonResponse(200, { access_token: 'AT', expires_in: 3599 })) as unknown as HttpFn;
    const auth = new ObsidianDriveAuth({ http, store, deviceCredentials: DEVICE });

    expect(await auth.getAccessToken()).toBe('AT');
    const params = sentParams(http);
    expect(params.get('client_id')).toBe('dev-id');
    expect(params.get('refresh_token')).toBe('1//dev');
  });

  it('caches the access token until it nearly expires', async () => {
    const store = memoryStore();
    await store.setRefresh('1//dev', 'device');
    const http = vi.fn(async () => jsonResponse(200, { access_token: 'AT', expires_in: 3599 })) as unknown as HttpFn;
    const auth = new ObsidianDriveAuth({ http, store, deviceCredentials: DEVICE });
    await auth.getAccessToken();
    await auth.getAccessToken();
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('uses the BYO credentials when configured, whatever issued the token', async () => {
    const store = memoryStore();
    await store.setRefresh('1//byo');
    const http = vi.fn(async () => jsonResponse(200, { access_token: 'AT', expires_in: 3599 })) as unknown as HttpFn;
    const auth = new ObsidianDriveAuth({
      http, store, deviceCredentials: DEVICE, byoCredentials: () => ({ clientId: 'mine', clientSecret: 's' }),
    });
    await auth.getAccessToken();
    expect(sentParams(http).get('client_id')).toBe('mine');
  });

  it('asks to reconnect a token issued by the former sign-in server, without calling anyone', async () => {
    const store = memoryStore();
    await store.setRefresh('1//legacy');
    const http = vi.fn<HttpFn>();
    const auth = new ObsidianDriveAuth({ http, store, deviceCredentials: DEVICE });

    await expect(auth.getAccessToken()).rejects.toThrow('NEED_INTERACTIVE_AUTH');
    expect(http).not.toHaveBeenCalled();
    expect(await store.getRefresh()).toBeNull();
  });

  it('forgets the token when Google answers invalid_grant', async () => {
    const store = memoryStore();
    await store.setRefresh('1//dev', 'device');
    const http = vi.fn(async () => jsonResponse(400, { error: 'invalid_grant' })) as unknown as HttpFn;
    const auth = new ObsidianDriveAuth({ http, store, deviceCredentials: DEVICE });

    await expect(auth.getAccessToken()).rejects.toThrow('NEED_INTERACTIVE_AUTH');
    expect(await store.getRefresh()).toBeNull();
  });

  it('keeps the token on a transient outage', async () => {
    const store = memoryStore();
    await store.setRefresh('1//dev', 'device');
    const http = vi.fn(async () => jsonResponse(502, 'bad gateway')) as unknown as HttpFn;
    const auth = new ObsidianDriveAuth({ http, store, deviceCredentials: DEVICE });

    await expect(auth.getAccessToken()).rejects.toThrow(/502/);
    expect(await store.getRefresh()).toBe('1//dev');
  });

  it('forgets the issuer when the account is disconnected', async () => {
    const store = memoryStore();
    await store.setRefresh('1//dev', 'device');
    await store.clear();
    expect(await store.getIssuer()).toBeNull();
  });
});

describe('per-file token enforcement', () => {
  const narrow = 'https://www.googleapis.com/auth/drive.file';
  const broad = 'https://www.googleapis.com/auth/drive';
  it.each([undefined, broad, narrow + ' ' + broad])('never refreshes or exposes a legacy/broad grant %s', async scope => {
    const store = memoryStore(); await store.setRefresh('fixture', 'device', scope);
    const http = vi.fn<HttpFn>();
    const auth = new ObsidianDriveAuth({ store, http, deviceCredentials: DEVICE, requiredScope: narrow });
    expect(await auth.isConnected()).toBe(false);
    await expect(auth.getAccessToken()).rejects.toThrow('NEED_INTERACTIVE_AUTH');
    expect(http).not.toHaveBeenCalled(); expect(await store.getRefresh()).toBeNull();
  });
  it('allows omitted refresh scope only for an already verified narrow grant', async () => {
    const store = memoryStore(); await store.setRefresh('fixture', 'device', narrow);
    const http: HttpFn = async () => jsonResponse(200, { access_token: 'fixture-access', expires_in: 3600 });
    const auth = new ObsidianDriveAuth({ store, http, deviceCredentials: DEVICE, requiredScope: narrow });
    expect(await auth.getAccessToken()).toBe('fixture-access');
    expect(await store.getScope()).toBe(narrow);
  });
  it('refuses a refresh response that expands access', async () => {
    const store = memoryStore(); await store.setRefresh('fixture', 'device', narrow);
    const validateAccessToken = vi.fn();
    const auth = new ObsidianDriveAuth({ store, deviceCredentials: DEVICE, requiredScope: narrow, validateAccessToken,
      http: async () => jsonResponse(200, { access_token: 'fixture', expires_in: 3600, scope: broad }) });
    await expect(auth.getAccessToken()).rejects.toThrow('NEED_INTERACTIVE_AUTH');
    expect(validateAccessToken).not.toHaveBeenCalled(); expect(await store.getRefresh()).toBeNull();
  });
  it.each([undefined, broad, narrow + ' ' + broad])('rejects a new unverified scope before account validation %s', async scope => {
    const store = memoryStore(); const validateAccessToken = vi.fn();
    const auth = new ObsidianDriveAuth({ store, http: vi.fn<HttpFn>(), deviceCredentials: DEVICE, requiredScope: narrow, validateAccessToken });
    await expect(auth.setRefresh('fixture', 'device', 'fixture-access', scope)).rejects.toThrow('NEED_INTERACTIVE_AUTH');
    expect(validateAccessToken).not.toHaveBeenCalled(); expect(await store.getRefresh()).toBeNull();
  });
  it('does not save a connection cancelled during identity verification', async () => {
    const store = memoryStore(); let current = true;
    const auth = new ObsidianDriveAuth({ store, http: vi.fn<HttpFn>(), deviceCredentials: DEVICE, requiredScope: narrow,
      validateAccessToken: async () => { current = false; } });
    await expect(auth.setRefresh('fixture', 'device', 'fixture-access', narrow, () => current)).rejects.toThrow('NEED_INTERACTIVE_AUTH');
    expect(await store.getRefresh()).toBeNull();
  });
});
