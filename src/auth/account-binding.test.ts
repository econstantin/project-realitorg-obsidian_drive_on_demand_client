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
