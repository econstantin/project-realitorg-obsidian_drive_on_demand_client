import { describe, it, expect, vi } from 'vitest';
import { AccountBinding } from './account-binding';
import { ObsidianDriveAuth } from './drive-auth';
import { TokenStore, type PersistAdapter } from './token-store';
import { DriveClient } from '../drive/drive-client';
import { PluginDataStore, keyedAdapter, quarantineUnboundSyncState } from '../plugin-data';
import type { HttpFn } from '../http';

function memory(seed: Record<string, unknown> = {}): PersistAdapter {
  let data = seed;
  return { load: async () => data, save: async (next) => { data = next; } };
}
const response = (body: unknown, status = 200) => ({ status, text: JSON.stringify(body), json: <T>() => body as T });

describe('AccountBinding', () => {
  it('binds the first verified stable ID and allows the same account after restart', async () => {
    const adapter = memory();
    const http = vi.fn<HttpFn>(async () => response({ user: { permissionId: 'ACCOUNT_A' } }));
    await new AccountBinding(adapter, http).verify('fixture-access');
    await new AccountBinding(adapter, http).verify('new-access-for-same-account');
    expect(await adapter.load()).toEqual({ accountId: 'ACCOUNT_A' });
    expect(JSON.stringify(await adapter.load())).not.toContain('access');
    expect(http.mock.calls[0][0].url).toContain('user(permissionId)');
  });

  it('rejects a different account without replacing the owner', async () => {
    const adapter = memory({ accountId: 'ACCOUNT_A' });
    const http: HttpFn = async () => response({ user: { permissionId: 'ACCOUNT_B' } });
    await expect(new AccountBinding(adapter, http).verify('fixture')).rejects.toThrow('another Google account');
    expect(await adapter.load()).toEqual({ accountId: 'ACCOUNT_A' });
  });

  it.each([undefined, '', 42])('fails closed for unavailable account identity %s', async (id) => {
    const adapter = memory();
    await expect(new AccountBinding(adapter, async () => response({ user: { permissionId: id } })).verify('fixture'))
      .rejects.toThrow('could not be verified');
    expect(await adapter.load()).toEqual({});
  });

  it('keeps verification failures retryable without authorizing an unverified account', async () => {
    const adapter = memory();
    const http = vi.fn<HttpFn>().mockResolvedValueOnce(response({}, 503))
      .mockResolvedValueOnce(response({ user: { permissionId: 'ACCOUNT_A' } }));
    const binding = new AccountBinding(adapter, http);
    await expect(binding.verify('fixture')).rejects.toThrow('503');
    expect(await adapter.load()).toEqual({});
    await binding.verify('fixture');
    expect(await adapter.load()).toEqual({ accountId: 'ACCOUNT_A' });
  });

  it('serializes simultaneous attempts so two different accounts cannot bind the same vault', async () => {
    const adapter = memory();
    const http: HttpFn = async (req) => response({ user: { permissionId: req.headers?.Authorization?.endsWith('A') ? 'A' : 'B' } });
    const binding = new AccountBinding(adapter, http);
    const result = await Promise.allSettled([binding.verify('A'), binding.verify('B')]);
    expect(result.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(await adapter.load()).toEqual({ accountId: 'A' });
  });

  it('does not expose old Drive IDs to another account after disconnect/reconnect', async () => {
    const blob = { accountBinding: { accountId: 'ACCOUNT_A' }, mirror: { entries: { 'old.md': { driveId: 'OLD_ID' } } } };
    const data = new PluginDataStore(async () => blob, async () => {}); await data.init();
    expect(await quarantineUnboundSyncState(data)).toBe(false);
    const http = vi.fn<HttpFn>(async (req) => {
      if (req.url.includes('/about?')) return response({ user: { permissionId: req.headers?.Authorization === 'Bearer B_ACCESS' ? 'ACCOUNT_B' : 'ACCOUNT_A' } });
      throw new Error('No file API may run for the rejected account');
    });
    const binding = new AccountBinding(keyedAdapter(data, 'accountBinding'), http);
    const auth = new ObsidianDriveAuth({ store: new TokenStore(keyedAdapter(data, 'rt')), http,
      deviceCredentials: { clientId: 'fixture', clientSecret: 'fixture' }, validateAccessToken: (t) => binding.verify(t) });
    await auth.setRefresh('A_REFRESH', 'device', 'A_ACCESS'); await auth.disconnect();
    await expect(auth.setRefresh('B_REFRESH', 'device', 'B_ACCESS')).rejects.toThrow('another Google account');
    const drive = new DriveClient(http, () => auth.getAccessToken());
    await expect(drive.getRevision('OLD_ID')).rejects.toThrow('NEED_INTERACTIVE_AUTH');
    expect(data.get().mirror).toEqual(blob.mirror);
    expect(http.mock.calls.every(([req]) => req.url.includes('/about?'))).toBe(true);
    await auth.setRefresh('A_REFRESH_AGAIN', 'device', 'A_ACCESS');
    expect(await auth.isConnected()).toBe(true);
    expect(data.get().mirror).toEqual(blob.mirror);
  });
});

describe('cancelled account binding', () => {
  it('does not bind a first account when cancellation occurs during identity lookup', async () => {
    const adapter = memory(); let current = true;
    const http: HttpFn = async () => { current = false; return response({ user: { permissionId: 'CANCELLED_ACCOUNT' } }); };
    const binding = new AccountBinding(adapter, http);
    await expect(binding.verify('fixture', () => current)).rejects.toThrow('cancelled');
    expect((await adapter.load()).accountId).toBeUndefined();
  });
  it('restores the prior owner state if cancelled while the identity save is pending', async () => {
    let data: Record<string, unknown> = {}; let current = true; let saving = 0;
    const adapter: PersistAdapter = { load: async () => data, save: async next => {
      data = structuredClone(next); if (++saving === 1) current = false;
    } };
    const binding = new AccountBinding(adapter, async () => response({ user: { permissionId: 'CANCELLED_ACCOUNT' } }));
    await expect(binding.verify('fixture', () => current)).rejects.toThrow('cancelled');
    expect((await adapter.load()).accountId).toBeUndefined();
  });
});

describe('account and token connection transaction', () => {
  const narrow = 'https://www.googleapis.com/auth/drive.file';
  async function fixture() {
    const accounts = memory(); const tokens = memory();
    let blockLoad = true; let release!: () => void; let started!: () => void;
    const pendingLoad = new Promise<void>(resolve => { started = resolve; });
    const tokenAdapter: PersistAdapter = { load: async () => {
      if (blockLoad) { blockLoad = false; started(); await new Promise<void>(resolve => { release = resolve; }); }
      return tokens.load();
    }, save: next => tokens.save(next) };
    const binding = new AccountBinding(accounts, async req => response({ user: { permissionId: req.headers?.Authorization === 'Bearer B_ACCESS' ? 'B' : 'A' } }));
    const store = new TokenStore(tokenAdapter);
    const auth = new ObsidianDriveAuth({ store, requiredScope: narrow, http: vi.fn<HttpFn>(), deviceCredentials: { clientId: 'fixture', clientSecret: 'fixture' },
      commitConnection: (token, current, commit) => binding.verify(token, current, commit) });
    return { accounts, tokens, auth, pendingLoad, release: () => release() };
  }
  it('rolls back a first owner when cancellation occurs later during token persistence', async () => {
    const f = await fixture(); let current = true;
    const connecting = f.auth.setRefresh('fixture-refresh-A', 'device', 'A_ACCESS', narrow, () => current);
    await f.pendingLoad; expect((await f.accounts.load()).accountId).toBe('A');
    current = false; f.release();
    await expect(connecting).rejects.toThrow('cancelled');
    expect((await f.accounts.load()).accountId).toBeUndefined(); expect((await f.tokens.load()).rt).toBeUndefined();
  });
  it('lets a competing new connection commit after cancelled-owner rollback without erasing its state', async () => {
    const f = await fixture();
    const first = f.auth.setRefresh('fixture-refresh-A', 'device', 'A_ACCESS', narrow);
    await f.pendingLoad;
    const next = f.auth.setRefresh('fixture-refresh-B', 'device', 'B_ACCESS', narrow);
    f.release();
    const results = await Promise.allSettled([first, next]);
    expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled']);
    expect((await f.accounts.load()).accountId).toBe('B'); expect(await f.auth.isConnected()).toBe(true);
  });
});

describe('background access during a connection commit', () => {
  it('does not read a provisional token or revive a cancelled first owner', async () => {
    let release!: () => void; let saving!: () => void; let delayed = false; let current = true;
    const pendingSave = new Promise<void>(resolve => { saving = resolve; });
    const blob = new PluginDataStore(async () => ({}), async data => {
      if (!delayed && (data.rt as { rt?: string } | undefined)?.rt) {
        delayed = true; saving(); await new Promise<void>(resolve => { release = resolve; });
      }
    });
    await blob.init();
    const http = vi.fn<HttpFn>(async req => req.url.includes('/about?')
      ? response({ user: { permissionId: 'A' } })
      : response({ access_token: 'fixture-access', expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive.file' }));
    const binding = new AccountBinding(keyedAdapter(blob, 'accountBinding'), http);
    const auth = new ObsidianDriveAuth({ store: new TokenStore(keyedAdapter(blob, 'rt')), http,
      deviceCredentials: { clientId: 'fixture', clientSecret: 'fixture' }, requiredScope: 'https://www.googleapis.com/auth/drive.file',
      validateAccessToken: (token, valid) => binding.verify(token, valid),
      commitConnection: (token, valid, commit) => binding.verify(token, valid, commit) });
    const connecting = auth.setRefresh('fixture-refresh', 'device', 'fixture-access', 'https://www.googleapis.com/auth/drive.file', () => current);
    await pendingSave;
    const reading = auth.getAccessToken(); void reading.catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 0));
    current = false; release();
    const results = await Promise.allSettled([connecting, reading]);
    expect(http.mock.calls.some(([req]) => req.url.includes('/token'))).toBe(false);
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
    expect((blob.get().accountBinding as { accountId?: string }).accountId).toBeUndefined();
    expect(await auth.isConnected()).toBe(false);
  });
});
