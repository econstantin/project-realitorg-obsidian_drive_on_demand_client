import { describe, it, expect, vi } from 'vitest';
import GoogleDriveFodPlugin from './main';
import { Platform } from 'obsidian';
import { deviceLocalAdapter } from './auth/device-storage';

describe('automatic uploads outside selected folders', () => {
  it.each([
    [undefined, false],
    [{}, false],
    [{ autoUpload: false }, false],
    [{ autoUpload: true }, true],
  ])('requires an explicit opt-in in preferences %j', (prefs, expected) => {
    const plugin = { data: { get: () => ({ prefs }) } };
    expect(GoogleDriveFodPlugin.prototype.isAutoUpload.call(plugin as never)).toBe(expected);
  });
});

describe('device-local authentication upgrade', () => {
  function fixture() {
    const values = new Map<string, unknown>();
    const app = { loadLocalStorage: (key: string) => values.get(key) ?? null,
      saveLocalStorage: (key: string, value: unknown) => { values.set(key, structuredClone(value)); } };
    const blob: Record<string, unknown> = { rt: { rt: 'fixture-legacy', issuer: 'device' }, byo: { clientId: 'fixture-client', clientSecret: 'fixture-secret' }, workingRoot: { id: 'root-fixture' } };
    const disconnect = vi.fn(async () => {});
    const persist = vi.fn(async () => {});
    const plugin = { app, data: { get: () => blob, persist }, cancelAuth: vi.fn(),
      auth: { isConnected: vi.fn(async () => false), disconnect,
        importStoredSession: async (work: (current: () => boolean) => Promise<void>) => work(() => true) },
      hasLegacyDesktopCredentials: () => Platform.isDesktop && Boolean((blob.rt as Record<string, unknown> | undefined)?.rt),
      byoStore: { get: async () => null }, settingTab: { refresh: vi.fn() } };
    return { plugin, blob, app, persist, disconnect };
  }
  it('imports only locally and removes legacy file credentials while preserving ledgers', async () => {
    const f = fixture(); await GoogleDriveFodPlugin.prototype.importLegacyDesktopCredentials.call(f.plugin as never);
    expect(await deviceLocalAdapter(f.app, 'rt').load()).toMatchObject({ rt: 'fixture-legacy' });
    expect(f.blob.rt).toBeUndefined(); expect(f.blob.byo).toBeUndefined();
    expect(f.blob.workingRoot).toEqual({ id: 'root-fixture' });
  });
  it('does not discard an already connected device session', async () => {
    const f = fixture(); f.plugin.auth.isConnected.mockResolvedValue(true);
    await expect(GoogleDriveFodPlugin.prototype.importLegacyDesktopCredentials.call(f.plugin as never)).rejects.toThrow('Disconnect');
    expect(f.disconnect).not.toHaveBeenCalled(); expect(f.blob.rt).toBeTruthy();
  });
  it('rolls back local and in-memory migration if file persistence fails', async () => {
    const f = fixture(); f.persist.mockRejectedValue(new Error('disk full'));
    await expect(GoogleDriveFodPlugin.prototype.importLegacyDesktopCredentials.call(f.plugin as never)).rejects.toThrow('disk full');
    expect(await deviceLocalAdapter(f.app, 'rt').load()).toEqual({});
    expect(await deviceLocalAdapter(f.app, 'byo').load()).toEqual({}); expect(f.blob.rt).toBeTruthy(); expect(f.blob.byo).toBeTruthy();
  });
  it('never imports legacy credentials on mobile', async () => {
    const f = fixture(); const previous = Platform.isDesktop;
    try {
      Platform.isDesktop = false;
      await GoogleDriveFodPlugin.prototype.importLegacyDesktopCredentials.call(f.plugin as never);
      expect(f.disconnect).not.toHaveBeenCalled(); expect(await deviceLocalAdapter(f.app, 'rt').load()).toEqual({});
    } finally { Platform.isDesktop = previous; }
  });
  it('invalidates the old session before saving new desktop client credentials', async () => {
    const order: string[] = [];
    const plugin = { cancelAuth() {}, auth: { disconnect: async () => { order.push('disconnect'); } },
      byoStore: { set: async () => { order.push('save'); }, get: async () => null }, afterDisconnect: async () => {} };
    await GoogleDriveFodPlugin.prototype.setByoConfig.call(plugin as never, { clientId: 'fixture', clientSecret: 'fixture' });
    expect(order).toEqual(['disconnect', 'save']);
  });
});


describe('Drive polling preferences', () => {
  it.each([undefined, null, 0, -5, 1, 17, '15', NaN, Infinity])('defaults safely for invalid stored interval %s', value => {
    const plugin = { data: { get: () => ({ prefs: { drivePollingSeconds: value } }) } };
    expect(GoogleDriveFodPlugin.prototype.getDrivePollingIntervalSeconds.call(plugin as never)).toBe(15);
  });
  it.each([10, 15, 30, 60, 120, 300])('persists interval %s for a reloaded plugin without replacing other preferences', async seconds => {
    const blob = { prefs: { autoUpload: false, drivePollingSeconds: 15 } };
    let saved: unknown;
    const persist = vi.fn(async () => { saved = structuredClone(blob); });
    const plugin = { data: { get: () => blob, persist } };
    await GoogleDriveFodPlugin.prototype.setDrivePollingIntervalSeconds.call(plugin as never, seconds);
    const restarted = { data: { get: () => saved } };
    expect(GoogleDriveFodPlugin.prototype.getDrivePollingIntervalSeconds.call(restarted as never)).toBe(seconds);
    expect(blob.prefs.autoUpload).toBe(false); expect(persist).toHaveBeenCalledOnce();
  });
});
