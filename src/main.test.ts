import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import GoogleDriveFodPlugin from './main';
import { Platform, type ViewCreator, type WorkspaceLeaf } from 'obsidian';
import { deviceLocalAdapter } from './auth/device-storage';
import { DriveClient } from './drive/drive-client';
import { FolderRootSync } from './panel/folder-root-sync';
import { PushManager } from './panel/push-manager';
import { PullManager } from './panel/pull-manager';
import { RemoteChangeSync } from './panel/remote-change-sync';
import { ActivityModal } from './panel/activity-modal';
import type { Job } from './panel/activity';
import { statusLine } from './panel/sync-status';
import type { DriveTreeView } from './panel/tree-view';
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
  beforeEach(() => {
    vi.useFakeTimers();
    setLang('en');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function startPlugin(pending: string[] = [], openPaths: string[] = [], activate = true) {
    const layoutReady: Array<() => void> = [];
    const registerView = vi.fn<(viewType: string, createView: ViewCreator) => void>();
    const plugin = new GoogleDriveFodPlugin({} as never, {} as never);
    Object.assign(plugin, {
      app: {
        vault: { configDir: '.obsidian', on: vi.fn(), getFiles: () => [], getRoot: () => null },
        workspace: {
          onLayoutReady: (cb: () => void) => layoutReady.push(cb),
          on: vi.fn(), getLeavesOfType: () => [],
          iterateAllLeaves: (visit: (leaf: { view: { file: { path: string } } }) => void) => {
            for (const path of openPaths) visit({ view: { file: { path } } });
          },
        },
        loadLocalStorage: (key: string) => key.endsWith('installation-id') ? 'a'.repeat(43) : null,
      },
      loadData: async () => ({
        deviceInstallationId: 'a'.repeat(43), drivePermissionModel: 'folder-sync-v1',
        accountBinding: { accountId: 'fixture-account' },
        workingRoot: { workingRoot: { id: 'fixture-root', name: 'Vault' } },
        scheduler: { changesRootId: 'fixture-root', changesToken: 'fixture-cursor', inventoryVerifiedAt: Date.now() },
        outbox: { pending },
        sync: { syncedFiles: openPaths },
      }),
      saveData: vi.fn(async () => {}),
      addStatusBarItem: () => ({ addClass() {}, empty() {}, removeClasses() {}, setAttr() {} }),
      addCommand: vi.fn(), registerInterval: vi.fn(), registerView, addRibbonIcon: vi.fn(),
      registerObsidianProtocolHandler: vi.fn(), addSettingTab: vi.fn(), placePanelOnce: vi.fn(),
    });
    await plugin.onload();
    const view = registerView.mock.calls[0][1]({} as WorkspaceLeaf) as DriveTreeView;
    const store = view['statusSource']!.store;
    const start = async () => {
      layoutReady.forEach(cb => cb());
      await vi.advanceTimersByTimeAsync(0);
    };
    if (activate) await start();
    return { plugin, start, activity: plugin.activity, view, store, banner: () => statusLine(store.get(), Date.now()) };
  }

  it('shows startup work, reports failed checks once per attempt, and waits for a successful Drive check', async () => {
    let failStartup!: (error: Error) => void;
    const startup = new Promise<void>((_resolve, reject) => { failStartup = reject; });
    vi.spyOn(PushManager.prototype, 'flushPending').mockReturnValueOnce(startup);
    let finishDriveCheck!: () => void;
    const driveCheck = new Promise<void>(resolve => { finishDriveCheck = resolve; });
    const scan = vi.spyOn(RemoteChangeSync.prototype, 'scan')
      .mockRejectedValueOnce(new NetworkError('Load failed'))
      .mockReturnValue(driveCheck);
    const { activity, banner } = await startPlugin();
    expect(scan).not.toHaveBeenCalled();
    expect(banner()).toEqual({ tone: 'busy', text: 'Syncing…' });
    expect(activity.running()).toMatchObject({
      title: 'Startup sync', step: 'Sending queued local changes…',
    });

    failStartup(new NetworkError('Connection lost'));
    await vi.advanceTimersByTimeAsync(0);
    expect(banner()).toMatchObject({ tone: 'error', action: 'retry' });
    expect(activity.jobs()).toMatchObject([{ state: 'failed', summary: 'Connection lost' }]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(scan).not.toHaveBeenCalled();
    expect(banner()).toMatchObject({ tone: 'error', action: 'retry' });
    expect(activity.jobs()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(activity.jobs()).toHaveLength(2);
    expect(banner()).toMatchObject({ tone: 'error', action: 'retry' });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(activity.jobs()).toHaveLength(2);
    expect(banner()).toMatchObject({ tone: 'error', action: 'retry' });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(activity.running()).toMatchObject({ step: 'Preparing Drive check…' });
    finishDriveCheck();
    await vi.advanceTimersByTimeAsync(0);
    expect(activity.running()).toBeUndefined();
    expect(activity.jobs()[0]).toMatchObject({ state: 'done', summary: 'Startup check complete' });
    expect(banner()).toMatchObject({ tone: 'ok' });
  });

  it('identifies a stalled open-note refresh separately from local recovery', async () => {
    let finishRefresh!: () => void;
    const refresh = new Promise<'up-to-date'>(resolve => {
      finishRefresh = () => resolve('up-to-date');
    });
    vi.spyOn(PullManager.prototype, 'refreshFile').mockReturnValueOnce(refresh);
    const scan = vi.spyOn(RemoteChangeSync.prototype, 'scan').mockResolvedValue(undefined);
    const { activity } = await startPlugin([], ['open.md']);

    expect(scan).not.toHaveBeenCalled();
    expect(activity.running()).toMatchObject({ step: 'Refreshing open notes from Drive…' });
    finishRefresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(scan).toHaveBeenCalledOnce();
    expect(activity.running()).toBeUndefined();
  });

  it('identifies a waiting Drive page and the later local sweep separately', async () => {
    let finishPage!: (page: Awaited<ReturnType<DriveClient['listChanges']>>) => void;
    const page = new Promise<Awaited<ReturnType<DriveClient['listChanges']>>>(resolve => { finishPage = resolve; });
    const listChanges = vi.spyOn(DriveClient.prototype, 'listChanges')
      .mockResolvedValueOnce({ changes: [], nextPageToken: 'fixture-next-page' })
      .mockReturnValueOnce(page);
    let finishSweep!: () => void;
    const sweep = new Promise<void>(resolve => { finishSweep = resolve; });
    const sweepLocal = vi.spyOn(FolderRootSync.prototype, 'sweepLocal').mockReturnValueOnce(sweep);
    const { activity } = await startPlugin();

    expect(listChanges.mock.calls.map(([token]) => token)).toEqual(['fixture-cursor', 'fixture-next-page']);
    expect(sweepLocal).not.toHaveBeenCalled();
    expect(activity.running()?.step).toBe('Reading Drive change feed · page 2');

    finishPage({ changes: [], newStartPageToken: 'fixture-cursor' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sweepLocal).toHaveBeenCalledOnce();
    expect(activity.running()?.step).toBe('Looking for local files to upload…');

    finishSweep();
    await vi.advanceTimersByTimeAsync(0);
    expect(activity.running()).toBeUndefined();
  });

  function bandElement<K extends keyof HTMLElementTagNameMap>(tag: K, options?: { cls?: string; text?: string }): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    el.className = options?.cls ?? '';
    el.textContent = options?.text ?? '';
    const create = <T extends keyof HTMLElementTagNameMap>(type: T, childOptions?: { cls?: string; text?: string }) =>
      el.appendChild(bandElement(type, childOptions));
    return Object.assign(el, {
      empty: () => el.replaceChildren(),
      addClass: (cls: string) => el.classList.add(cls),
      toggleClass: (cls: string, enabled: boolean) => el.classList.toggle(cls, enabled),
      setAttr: (name: string, value: string) => el.setAttribute(name, value),
      setText: (value: string) => { el.textContent = value; },
      createEl: create,
      createDiv: (childOptions?: { cls?: string; text?: string }) => create('div', childOptions),
      createSpan: (childOptions?: { cls?: string; text?: string }) => create('span', childOptions),
      setCssProps: (props: Record<string, string>) => {
        for (const [name, value] of Object.entries(props)) el.style.setProperty(name, value);
      },
    });
  }

  function activityCard(plugin: GoogleDriveFodPlugin, job: Job): HTMLElement {
    const card = bandElement('div');
    const modal = new ActivityModal({} as never, plugin.activity, vi.fn());
    modal['renderJob'](card, job);
    return card;
  }

  it.each([false, true])('shows one live bar while a repair waits behind startup (cancel=%s)', async cancelRepair => {
    // Startup owns the serialized remote scan. Repair is a separate caller,
    // with its own cancellation scope, waiting for that same queue to drain.
    let release!: () => void;
    const waiting = new Promise<Awaited<ReturnType<DriveClient['listChanges']>>>(resolve => {
      release = () => resolve({ changes: [], newStartPageToken: 'fixture-cursor' });
    });
    vi.spyOn(DriveClient.prototype, 'listChanges').mockReturnValueOnce(waiting)
      .mockResolvedValue({ changes: [], newStartPageToken: 'fixture-cursor' });
    vi.spyOn(DriveClient.prototype, 'children').mockResolvedValue([]);
    vi.spyOn(DriveClient.prototype, 'verifySyncTarget').mockResolvedValue(undefined);
    const { plugin, activity, view } = await startPlugin();
    const owner = activity.running()!;
    const repair = plugin.syncNow().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    const queued = activity.jobs().find(job => job.id !== owner.id)!;
    expect(queued.waitingFor).toBe(owner.id);
    expect(activity.running()).toBe(owner);
    const modal = new ActivityModal({} as never, activity, vi.fn());
    const content = bandElement('div');
    Object.assign(modal, { contentEl: content });
    modal['render']();
    const band = bandElement('div'); Reflect.set(view, 'bandEl', band); view['renderBand']();
    expect(content.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
    expect(content.querySelector('.is-secondary')?.textContent).toContain('Waiting for Startup sync');
    expect(band.textContent).toContain('Reading Drive change feed');
    if (cancelRepair) {
      (content.querySelector('.is-secondary button') as HTMLButtonElement).click();
      expect(content.querySelector('.is-secondary button')?.textContent).toBe('Cancelling…');
    }
    release(); await vi.advanceTimersByTimeAsync(0); await repair;
    expect(owner.state).toBe('done');
    expect(queued.state).toBe(cancelRepair ? 'cancelled' : 'done');
    modal['update'](); view['renderBand']();
    expect(content.querySelectorAll('[role="progressbar"]')).toHaveLength(0);
    expect(activity.running()).toBeUndefined();
    expect(band.textContent).not.toContain('Waiting for Startup sync');
  });

  it('updates Settings repair when scheduled inventory starts during its content refresh', async () => {
    let finishRefresh!: () => void;
    const refreshing = new Promise<{ pulled: number; conflicts: number; failed: number }>(resolve => {
      finishRefresh = () => resolve({ pulled: 0, conflicts: 0, failed: 0 });
    });
    let finishListing!: () => void;
    const listing = new Promise<[]>(resolve => { finishListing = () => resolve([]); });
    const children = vi.spyOn(DriveClient.prototype, 'children').mockReturnValueOnce(listing);
    vi.spyOn(DriveClient.prototype, 'verifySyncTarget').mockResolvedValue(undefined);
    vi.spyOn(RemoteChangeSync.prototype, 'repair').mockResolvedValue({ renamed: 0, relinked: 0, removed: 0, relinkPending: 0, removalPending: 0, failed: 0 });
    const refresh = vi.spyOn(PullManager.prototype, 'refreshAllSynced').mockReturnValueOnce(refreshing);
    const scan = vi.spyOn(RemoteChangeSync.prototype, 'scan').mockImplementation(async ({ inventoryDue, discover }) => {
      if (inventoryDue) await discover(undefined, false);
    });
    const { plugin, activity, view } = await startPlugin();
    expect(activity.running()).toBeUndefined();
    const repair = plugin.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledOnce();
    const repairJob = activity.running()!;
    vi.setSystemTime(Date.now() + 3_600_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(children).toHaveBeenCalledOnce();
    const owner = activity.running()!;
    expect(owner).not.toBe(repairJob);
    finishRefresh();
    await vi.advanceTimersByTimeAsync(0);
    try {
      expect(activity.jobs().filter(job => job.state === 'running')).toHaveLength(2);
      expect(repairJob.progressText).toBe('Folders scanned: 0/1 found so far · Files checked: 0/0 found so far');
      expect(repairJob.step).toBe('Scanning Drive folders… · Hourly check');
      expect(activityCard(plugin, repairJob).textContent).toContain('Folders scanned: 0/1 found so far');
      const band = bandElement('div');
      Reflect.set(view, 'bandEl', band);
      view['renderBand']();
      expect(band.textContent).toContain('0/1');
      expect(activity.running()).toBe(owner);
    } finally { finishListing(); await vi.advanceTimersByTimeAsync(0); await repair; }
    expect(owner.state).toBe('done');
    expect(repairJob.state).toBe('done');
    expect(scan).toHaveBeenCalledTimes(2); // repair joined instead of starting another inventory
  });

  it('unpauses the Settings repair card and sidebar when inventory reconnects', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.spyOn(RemoteChangeSync.prototype, 'repair').mockResolvedValue({ renamed: 0, relinked: 0, removed: 0, relinkPending: 0, removalPending: 0, failed: 0 });
    vi.spyOn(PullManager.prototype, 'refreshAllSynced').mockResolvedValue({ pulled: 0, conflicts: 0, failed: 0 });
    let finishListing!: () => void;
    const listing = new Promise<[]>(resolve => { finishListing = () => resolve([]); });
    const children = vi.spyOn(DriveClient.prototype, 'children')
      .mockRejectedValueOnce(new NetworkError('Synthetic offline failure'))
      .mockReturnValueOnce(listing);
    vi.spyOn(DriveClient.prototype, 'verifySyncTarget').mockResolvedValue(undefined);
    vi.spyOn(RemoteChangeSync.prototype, 'scan')
      .mockResolvedValueOnce(undefined)
      .mockImplementation(async ({ discover }) => { await discover(undefined, false); });
    const { plugin, activity, view } = await startPlugin();
    const repair = plugin.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    const job = activity.running()!;
    const band = bandElement('div');
    Reflect.set(view, 'bandEl', band);
    view['renderBand']();
    expect(job.paused).toBe(true);
    expect(activityCard(plugin, job).classList.contains('is-paused')).toBe(true);
    expect(band.textContent).toContain('paused');
    await vi.advanceTimersByTimeAsync(4000); // waitUntilBack's foreground/network grace delay
    try {
      expect(children).toHaveBeenCalledTimes(2);
      view['renderBand']();
      expect(job.paused).toBe(false);
      const card = activityCard(plugin, job);
      expect(card.classList.contains('is-paused')).toBe(false);
      for (const text of [card.textContent, band.textContent]) {
        expect(text).toContain('Scan Drive folders');
        expect(text).toContain('Folders scanned: 0/1 found so far');
        expect(text).not.toContain('paused');
        expect(text).not.toContain('Paused:');
      }
    } finally { finishListing(); await vi.advanceTimersByTimeAsync(0); await repair; }
    expect(job.state).toBe('done');
  });

  it.each(['startup first', 'repair first'])('keeps Settings repair live when it shares startup inventory, %s', async order => {
    let finishListing!: () => void;
    const listing = new Promise<[]>(resolve => { finishListing = () => resolve([]); });
    const children = vi.spyOn(DriveClient.prototype, 'children').mockReturnValueOnce(listing);
    vi.spyOn(DriveClient.prototype, 'verifySyncTarget').mockResolvedValue(undefined);
    vi.spyOn(RemoteChangeSync.prototype, 'repair').mockResolvedValue({ renamed: 0, relinked: 0, removed: 0, relinkPending: 0, removalPending: 0, failed: 0 });
    vi.spyOn(PullManager.prototype, 'refreshAllSynced').mockResolvedValue({ pulled: 0, conflicts: 0, failed: 0 });
    vi.spyOn(RemoteChangeSync.prototype, 'scan').mockImplementationOnce(async ({ discover, onProgress }) => {
      onProgress?.({ stage: 'newCursor', reason: 'unbound' });
      await discover(undefined, false);
      onProgress?.({ stage: 'saveCursor' });
    });
    const { plugin, start, activity, view } = await startPlugin([], [], order === 'startup first');
    const repair = plugin.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    if (order === 'repair first') await start();
    const band = bandElement('div');
    Reflect.set(view, 'bandEl', band);
    view['renderBand']();
    expect(children).toHaveBeenCalledOnce();
    expect(activity.jobs()).toHaveLength(2);
    for (const job of activity.jobs()) {
      expect(job.step).toContain('Scanning Drive folders…');
      expect(job.progressText).toBe('Folders scanned: 0/1 found so far · Files checked: 0/0 found so far');
    }
    expect(band.textContent).toContain('Scan Drive folders');
    expect(band.textContent).toContain('Folders scanned: 0/1 found so far');
    expect(band.textContent).toContain('Next: Save checkpoint and catch up');
    expect(band.textContent).not.toContain('Waiting for folder discovery');
    finishListing();
    await vi.advanceTimersByTimeAsync(0);
    await repair;
    expect(activity.jobs().map(job => job.state)).toEqual(['done', 'done']);
  });

  it('clears only the retried Drive failure and preserves a fresh upload error with Retry during recovery', async () => {
    let finishCheck!: () => void;
    const waiting = new Promise<void>(resolve => { finishCheck = resolve; });
    let uploadFailure!: (path: string, error: unknown) => void;
    vi.spyOn(PushManager.prototype, 'flushPending').mockImplementation(async function (this: PushManager) {
      uploadFailure = this['opts'].onError!;
    });
    const scan = vi.spyOn(RemoteChangeSync.prototype, 'scan')
      .mockRejectedValueOnce(new Error('Previous Drive request timed out'))
      .mockImplementationOnce(async ({ onProgress }) => {
        onProgress?.({ stage: 'newCursor', reason: 'rejected' });
        onProgress?.({ stage: 'reconcileTracked', done: 2, total: 10, available: 2, unavailable: 0, deferred: 0 });
        await waiting;
      });
    const { activity, view, store } = await startPlugin();
    const band = bandElement('div');
    Reflect.set(view, 'bandEl', band);
    view['renderBand']();
    expect(band.textContent).toContain('Previous Drive request timed out');
    expect(band.textContent).toContain('Retry');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(scan).toHaveBeenCalledTimes(2);
    view['renderBand']();
    expect(band.textContent).toContain('Recovery 2/6 · Check tracked items');
    expect(band.textContent).not.toContain('Previous Drive request timed out');
    expect(store.get().error).toBeUndefined();

    uploadFailure('notes/unsent.md', new Error('Drive upload 403'));
    view['renderBand']();
    expect(band.className).toContain('is-error');
    expect(band.textContent).toContain('unsent.md : Drive upload 403');
    expect(band.textContent).toContain('Recovery 2/6 · Check tracked items');
    expect(band.textContent).toContain('Checking Drive metadata · 2/10');
    expect(band.textContent).toContain('Retry');
    const source = view['statusSource']!;
    const retry = vi.spyOn(source, 'retry').mockImplementation(() => {});
    const openActivity = vi.spyOn(source, 'openActivity').mockImplementation(() => {});
    Array.from(band.querySelectorAll('button')).find(button => button.textContent === 'Retry')!.click();
    expect(retry).toHaveBeenCalledOnce();
    Array.from(band.querySelectorAll('button')).find(button => button.textContent === 'Activity')!.click();
    expect(openActivity).toHaveBeenCalledOnce();
    expect(activity.running()?.plan?.phase).toBe('Recovery 2/6 · Check tracked items');

    store.update({ authNeeded: true });
    view['renderBand']();
    expect(band.textContent).toContain('Reconnect');
    expect(band.textContent).not.toContain('Retry');
    expect(band.textContent).not.toContain('Checking Drive metadata');
    store.update({ authNeeded: false, online: false, pending: 2 });
    view['renderBand']();
    expect(band.textContent).toContain('Offline: 2 change(s) waiting to be sent.');
    expect(band.textContent).not.toContain('Retry');
    finishCheck();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('keeps legacy recovery and folder discovery in one Activity entry and shows what follows the scan', async () => {
    let finishReconciliation!: () => void;
    const reconciliation = new Promise<void>(resolve => { finishReconciliation = resolve; });
    let finishListing!: () => void;
    const listing = new Promise<[]>(resolve => { finishListing = () => resolve([]); });
    let finishReplay!: () => void;
    const replay = new Promise<void>(resolve => { finishReplay = resolve; });
    vi.spyOn(DriveClient.prototype, 'children').mockReturnValueOnce(listing);
    vi.spyOn(DriveClient.prototype, 'verifySyncTarget').mockResolvedValue(undefined);
    vi.spyOn(RemoteChangeSync.prototype, 'scan').mockImplementationOnce(async ({ discover, onProgress }) => {
      onProgress?.({ stage: 'newCursor', reason: 'unbound' });
      onProgress?.({ stage: 'applyChanges', done: 526, total: 526 });
      await reconciliation;
      await discover(undefined, false);
      onProgress?.({ stage: 'saveCursor' });
      onProgress?.({ stage: 'changesPage', page: 1 });
      await replay;
    });
    const { activity, view } = await startPlugin();
    const band = bandElement('div');
    Reflect.set(view, 'bandEl', band);
    view['renderBand']();

    const id = activity.running()?.id;
    expect(band.textContent).toContain('Recovery 3/6 · Reconcile tracked items');
    expect(band.textContent).toContain('Applying Drive changes · 526/526');
    expect(band.textContent).toContain('Next: Scan Drive folders');
    finishReconciliation();
    await vi.advanceTimersByTimeAsync(0);
    view['renderBand']();

    expect(activity.jobs()).toHaveLength(1);
    expect(activity.running()).toMatchObject({
      id, title: 'Startup sync', step: 'Scanning Drive folders… · Drive changes',
      progressText: 'Folders scanned: 0/1 found so far · Files checked: 0/0 found so far',
      plan: {
        phase: 'Recovery 4/6 · Scan Drive folders',
        remaining: ['Save checkpoint and catch up', 'Check local files'],
      },
    });
    expect(band.textContent).toContain('Recovery 4/6 · Scan Drive folders');
    expect(band.textContent).toContain('Next: Save checkpoint and catch up');
    expect(activity.running()?.cancel).toBeTypeOf('function');

    finishListing();
    await vi.advanceTimersByTimeAsync(0);
    view['renderBand']();
    expect(activity.jobs()).toHaveLength(1);
    expect(activity.running()).toMatchObject({
      id, step: 'Reading Drive change feed · page 1',
      plan: { phase: 'Recovery 5/6 · Save checkpoint and catch up', remaining: ['Check local files'] },
    });
    expect(activity.running()?.cancel).toBeUndefined();
    expect(band.textContent).toContain('Next: Check local files');

    finishReplay();
    await vi.advanceTimersByTimeAsync(0);
    expect(activity.jobs()).toMatchObject([{ id, state: 'done', summary: 'Startup check complete' }]);
  });

  it('updates the sidebar counter and bar without replacing the focused Activity button', async () => {
    let finishCheck!: () => void;
    const waiting = new Promise<void>(resolve => { finishCheck = resolve; });
    let nextItem = () => {};
    vi.spyOn(RemoteChangeSync.prototype, 'scan').mockImplementationOnce(async ({ onProgress }) => {
      nextItem = () => onProgress?.({ stage: 'applyChanges', done: 340, total: 428, current: 'notes/next.md' });
      onProgress?.({ stage: 'newCursor', reason: 'rejected' });
      onProgress?.({
        stage: 'reconcileTracked', done: 147, total: 428, current: 'notes/current.md',
        available: 140, unavailable: 7, deferred: 0,
      });
      onProgress?.({
        stage: 'request',
        request: { phase: 'waiting', endpoint: 'GET /drive/v3/files/{fileId}', startedAt: performance.now() },
      });
      await waiting;
    });
    const { activity, view } = await startPlugin();
    const band = document.body.appendChild(bandElement('div'));
    Reflect.set(view, 'bandEl', band);
    view['renderBand']();

    expect(band.querySelector('.gdrive-fod-band-text')?.textContent).toBe('Recovery 2/6 · Check tracked items');
    expect(band.querySelector('.gdrive-fod-band-counts')?.textContent).toContain('Checking Drive metadata · 147/428');
    expect(band.querySelector<HTMLElement>('.gdrive-fod-band-fill')?.style.getPropertyValue('--dod-progress')).toBe('34%');
    const button = band.querySelector('button')!;
    button.focus();
    nextItem();
    view['renderBand']();
    expect(document.activeElement).toBe(button);
    expect(band.querySelector('button')).toBe(button);
    expect(band.querySelector('.gdrive-fod-band-text')?.textContent).toBe('Recovery 3/6 · Reconcile tracked items');
    expect(band.querySelector('.gdrive-fod-band-counts')?.textContent).toContain('Applying Drive changes · 340/428');
    expect(activity.running()).toMatchObject({
      current: 'notes/next.md', context: 'Drive rejected the saved change cursor.',
      details: undefined,
    });
    band.remove();
    finishCheck();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('reports changes left in the outbox after a successful startup Drive check', async () => {
    const flush = vi.spyOn(PushManager.prototype, 'flush').mockRejectedValue(new NetworkError('Upload failed'));
    vi.spyOn(RemoteChangeSync.prototype, 'scan').mockResolvedValue(undefined);

    const { activity, store } = await startPlugin(['draft.md']);

    expect(flush).toHaveBeenCalledWith('draft.md');
    expect(store.get().pending).toBe(1);
    expect(typeof store.get().lastSyncAt).toBe('number');
    expect(activity.jobs()[0]).toMatchObject({
      state: 'done', summary: 'Drive check complete. Changes still queued: 1.',
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(flush).toHaveBeenCalledTimes(2);
  });

  it('keeps the offline warning visible in the sidebar during an active startup check', async () => {
    let finishDriveCheck!: () => void;
    const driveCheck = new Promise<void>(resolve => { finishDriveCheck = resolve; });
    vi.spyOn(RemoteChangeSync.prototype, 'scan').mockReturnValue(driveCheck);
    const { activity, view, store } = await startPlugin();
    const band = bandElement('div');
    Reflect.set(view, 'bandEl', band);
    store.update({ online: false, pending: 2 });
    view['renderBand']();

    expect(band.className).toContain('is-warn');
    expect(band.querySelector('.gdrive-fod-band-text')?.textContent).toBe('Offline: 2 change(s) waiting to be sent.');
    expect(activity.running()).toMatchObject({ step: 'Preparing Drive check…' });
    finishDriveCheck();
    await vi.advanceTimersByTimeAsync(0);
  });
});
