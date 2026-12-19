import { describe, it, expect, vi } from 'vitest';
import GoogleDriveFodPlugin from './main';
import { Platform, type ViewCreator, type WorkspaceLeaf } from 'obsidian';
import { deviceLocalAdapter } from './auth/device-storage';
import { PushManager } from './panel/push-manager';
import { RemoteChangeSync } from './panel/remote-change-sync';
import { statusLine, type SyncStatusStore } from './panel/sync-status';
import { NetworkError } from './util/network-error';
import { setLang } from './i18n';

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

describe('sync status after a restart', () => {
  it('shows startup work, reports a failed check, and waits for a successful Drive scan', async () => {
    vi.useFakeTimers();
    setLang('en');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let failStartup!: (error: Error) => void;
      const startup = new Promise<void>((_resolve, reject) => { failStartup = reject; });
      vi.spyOn(PushManager.prototype, 'flushPending').mockReturnValueOnce(startup);
      let finishDriveCheck!: () => void;
      const driveCheck = new Promise<void>(resolve => { finishDriveCheck = resolve; });
      const scan = vi.spyOn(RemoteChangeSync.prototype, 'scan')
        .mockRejectedValueOnce(new NetworkError('Load failed'))
        .mockReturnValue(driveCheck);
      const layoutReady: Array<() => void> = [];
      const registerView = vi.fn<(viewType: string, createView: ViewCreator) => void>();
      const plugin = new GoogleDriveFodPlugin({} as never, {} as never);
      Object.assign(plugin, {
        app: {
          vault: { configDir: '.obsidian', on: vi.fn(), getFiles: () => [], getRoot: () => null },
          workspace: {
            onLayoutReady: (cb: () => void) => layoutReady.push(cb),
            on: vi.fn(), iterateAllLeaves: vi.fn(), getLeavesOfType: () => [],
          },
          loadLocalStorage: (key: string) => key.endsWith('installation-id') ? 'a'.repeat(43) : null,
        },
        loadData: async () => ({
          deviceInstallationId: 'a'.repeat(43), drivePermissionModel: 'folder-sync-v1',
          accountBinding: { accountId: 'fixture-account' },
          workingRoot: { workingRoot: { id: 'fixture-root', name: 'Vault' } },
          scheduler: { changesRootId: 'fixture-root', changesToken: 'fixture-cursor' },
        }),
        addStatusBarItem: () => ({ addClass() {}, empty() {}, removeClasses() {}, setAttr() {} }),
        addCommand: vi.fn(), registerInterval: vi.fn(), registerView, addRibbonIcon: vi.fn(),
        registerObsidianProtocolHandler: vi.fn(), addSettingTab: vi.fn(), placePanelOnce: vi.fn(),
      });
      await plugin.onload();
      const view = registerView.mock.calls[0][1]({} as WorkspaceLeaf);
      const { store } = Reflect.get(view, 'statusSource') as { store: SyncStatusStore };
      const banner = () => statusLine(store.get(), Date.now());
      layoutReady.forEach(cb => cb());
      await vi.advanceTimersByTimeAsync(0);
      expect(scan).not.toHaveBeenCalled();
      expect(banner()).toEqual({ tone: 'busy', text: 'Syncing…' });
      expect(plugin.activity.running()).toMatchObject({
        title: 'Startup sync', progressText: 'Recovering local changes…',
      });

      failStartup(new NetworkError('Connection lost'));
      await vi.advanceTimersByTimeAsync(0);
      expect(banner()).toMatchObject({ tone: 'error', action: 'retry' });
      expect(plugin.activity.jobs()).toMatchObject([{ state: 'failed', summary: 'Connection lost' }]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(scan).not.toHaveBeenCalled();
      expect(banner()).toMatchObject({ tone: 'error', action: 'retry' });
      expect(plugin.activity.jobs()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(5000);
      expect(scan).toHaveBeenCalledTimes(1);
      expect(banner()).toMatchObject({ tone: 'error', action: 'retry' });

      await vi.advanceTimersByTimeAsync(30_000);
      expect(scan).toHaveBeenCalledTimes(2);
      expect(plugin.activity.running()).toMatchObject({ progressText: 'Checking Drive for changes…' });
      finishDriveCheck();
      await vi.advanceTimersByTimeAsync(0);
      expect(plugin.activity.running()).toBeUndefined();
      expect(plugin.activity.jobs()[0]).toMatchObject({ state: 'done', summary: 'Startup check complete' });
      expect(banner()).toMatchObject({ tone: 'ok' });
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});
