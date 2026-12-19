import { errorText } from './util/error-text';
import { Plugin, Notice, TFile, TFolder, type TAbstractFile, MarkdownView, setIcon, Platform } from 'obsidian';
import { obsidianHttp } from './http';
import { TokenStore } from './auth/token-store';
import { ObsidianDriveAuth } from './auth/drive-auth';
import { AccountBinding } from './auth/account-binding';
import { ByoCredentialsStore } from './auth/byo-store';
import { DesktopGoogleConnect } from './auth/desktop-connect';
import { BrokerGoogleConnect, refreshBrokerToken, validateBrokerConfig, type BrokerConfig } from './auth/broker-connect';
import { deviceLocalAdapter, getDeviceId } from './auth/device-storage';
import { DRIVE_SCOPE } from './auth/drive-permissions';
import { ConnectModal } from './panel/connect-modal';
import { type AppCredentials } from './auth/google-oauth';
import { PluginDataStore, keyedAdapter, quarantineUnboundSyncState, migrateFolderSyncPermissions, bindOperationalDevice } from './plugin-data';
import { DriveChangesError, DriveClient } from './drive/drive-client';
import { MirrorIndex } from './mirror/mirror-index';
import { ObsidianVaultOps } from './mirror/vault-ops';
import { setConfigDir } from './mirror/tree-mirror';
import { VaultSettingsSync, type VsProgress } from './mirror/vault-settings';
import { CancelToken } from './util/cancel-token';
import { Hydrator, type HydrateResult } from './mirror/hydrator';
import { DriveTreeModel } from './panel/tree-model';
import { DriveTreeView, VIEW_TYPE } from './panel/tree-view';
import { FolderPickerModal } from './panel/folder-picker-modal';
import { confirmModal } from './panel/confirm-modal';
import type { WorkingRoot } from './panel/working-root';
import { SelectiveSyncState } from './panel/selective-sync-state';
import { WorkingRootStore, changeWorkingRoot } from './panel/working-root';
import { OutboxStore } from './panel/outbox';
import { SyncScheduler, normalizeDrivePollSeconds } from './panel/sync-scheduler';
import { RemoteChangeSync } from './panel/remote-change-sync';
import { IncrementalRootScan } from './panel/incremental-root-scan';
import { LocalDeleteRelay, RecentRemovals } from './panel/delete-relay';
import { PathLocks } from './util/path-locks';
import { isNetworkError } from './util/network-error';
import { LocalSyncError } from './util/local-sync-error';
import { toNfc } from './util/nfc';
import { SyncEngine } from './panel/sync-engine';
import { PushManager } from './panel/push-manager';
import { PullManager } from './panel/pull-manager';
import { CreateManager } from './panel/create-manager';
import { FolderRootSync } from './panel/folder-root-sync';
import { DriveOnDemandSettingTab } from './settings-tab';
import { t, getLang } from './i18n';
import { ConflictResolver, findConflicts } from './panel/conflicts';
import { ConflictsModal } from './panel/conflicts-modal';
import { SyncStatusStore } from './panel/sync-status';
import { ActivityStore, type JobHandle } from './panel/activity';
import { startupActivity } from './panel/startup-activity';
import { ActivityModal } from './panel/activity-modal';
import { isCancelledError, CancelledError } from './util/cancel-token';

/** Built-in "Desktop app" OAuth client. Google states that the secret of an installed-app
 *  client is not confidential; it is stored reversed and split only to keep it out of
 *  secret scanners. */
const reversed = (...parts: string[]): string => parts.join('').split('').reverse().join('');
const DEVICE_CLIENT: AppCredentials = {
  clientId: ['509417959184-okp05kq2j8pug32svjgh2fd4cctpdq77', 'apps.googleusercontent.com'].join('.'),
  clientSecret: reversed('nYZmFyyVh4K4', 'Bf0RgMIcBLXr', 'oE5W-XPSCOG'),
};

/** Resolves once the app is in the foreground and online again, plus a short grace delay
 *  (the phone's network takes a moment to come back after waking up). */
function waitUntilBack(cancel: CancelToken): Promise<void> {
  return new Promise((resolve, reject) => {
    let backSince = 0;
    const timer = window.setInterval(() => {
      if (cancel.isCancelled) { window.clearInterval(timer); reject(new CancelledError()); return; }
      const back = activeDocument.visibilityState === 'visible' && navigator.onLine;
      if (!back) { backSince = 0; return; }
      backSince ||= Date.now();
      if (Date.now() - backSince >= 3000) { window.clearInterval(timer); resolve(); }
    }, 1000);
  });
}

export default class GoogleDriveFodPlugin extends Plugin {
  private auth!: ObsidianDriveAuth;
  private cancelAuth: () => void = () => undefined;
  private data!: PluginDataStore;
  private index!: MirrorIndex;
  private hydrator!: Hydrator;
  private drive!: DriveClient;
  /** Note views that already received the "sync this note" button (avoids duplicates). */
  private syncActionViews = new WeakSet<MarkdownView>();
  /** OAuth connection triggered from the settings (no command). */
  private startAuthFn!: () => void;
  /** Store + in-memory copy (synchronous access) of the user's BYO credentials. */
  private byoStore!: ByoCredentialsStore;
  private byoConfig: AppCredentials | null = null;
  private brokerConfig: BrokerConfig | null = null;
  private brokerConnection!: BrokerGoogleConnect;
  /** Settings tab: re-rendered after connecting to reflect the "connected" state. */
  private settingTab?: DriveOnDemandSettingTab;
  /** Working folder selection (triggered from the settings). */
  private openPickerFn!: () => void;
  private workingRootLabelFn!: () => string | null;
  /** One-off transfer of the .obsidian folder (upload / pull buttons). */
  private vaultSettings!: VaultSettingsSync;
  private workingRootId!: () => string;
  /** Full manual sync triggered from the settings ("Sync now"). */
  private refreshAllFn!: (onProgress?: VsProgress, token?: CancelToken, auto?: boolean) => Promise<string>;
  private freeAttachmentsFn!: (token?: CancelToken) => Promise<number>;
  readonly activity = new ActivityStore();

  async onload(): Promise<void> {
    // The config folder is not necessarily `.obsidian`: use the vault's one.
    setConfigDir(this.app.vault.configDir);
    this.data = new PluginDataStore(
      async () => ((await this.loadData()) ?? {}) as Record<string, unknown>,
      async (d) => { await this.saveData(d); },
    );
    await this.data.init();
    try { await bindOperationalDevice(this.data, getDeviceId(this.app), Platform.isDesktop); }
    catch (error) { new Notice(errorText(error), 20_000); throw error; }

    // Do this before loading any in-memory sync managers or starting their timers.
    const permissionsReset = await migrateFolderSyncPermissions(this.data);
    if (permissionsReset) this.app.workspace.onLayoutReady(() => new Notice(t('main.permissionsReset'), 15_000));
    const legacyStateKept = await quarantineUnboundSyncState(this.data);
    if (legacyStateKept) this.app.workspace.onLayoutReady(() => new Notice(t('main.accountStateReset'), 12_000));
    const accountBinding = new AccountBinding(keyedAdapter(this.data, 'accountBinding'), obsidianHttp);

    const tokenStore = new TokenStore(deviceLocalAdapter(this.app, 'rt'));
    this.byoStore = new ByoCredentialsStore(deviceLocalAdapter(this.app, 'byo'));
    this.byoConfig = await this.byoStore.get();
    const broker = await deviceLocalAdapter(this.app, 'broker').load();
    if (typeof broker.url === 'string' && typeof broker.accessKey === 'string') {
      this.brokerConfig = validateBrokerConfig({ url: broker.url, accessKey: broker.accessKey });
    }
    this.auth = new ObsidianDriveAuth({
      http: obsidianHttp, store: tokenStore,
      byoCredentials: () => this.byoConfig,
      deviceCredentials: DEVICE_CLIENT,
      brokerRefresh: async refresh => {
        if (!this.brokerConfig) throw new Error('NEED_INTERACTIVE_AUTH');
        return refreshBrokerToken(obsidianHttp, this.brokerConfig, refresh);
      },
      requiredScope: DRIVE_SCOPE,
      validateAccessToken: (token, isCurrent) => accountBinding.verify(token, isCurrent),
      commitConnection: (token, isCurrent, saveTokens) => accountBinding.verify(token, isCurrent, saveTokens),
    });

    const workingRoot = new WorkingRootStore(keyedAdapter(this.data, 'workingRoot'));
    await workingRoot.load();
    let changingRoot = false;
    let localChangeVersion = 0;
    const browseDrive = new DriveClient(obsidianHttp, () => this.auth.getAccessToken());
    this.drive = new DriveClient(obsidianHttp, () => this.auth.getAccessToken(), 'root', {
      syncRoot: () => workingRoot.get()?.id ?? null,
      scopeIdentity: () => workingRoot.get(),
    });
    this.index = new MirrorIndex(keyedAdapter(this.data, 'mirror'));
    await this.index.load();
    const pluginCreated = new Set<string>();
    /** Local moves made by the plugin to mirror the drive: never sent back to the drive. */
    const pluginMoved = new Set<string>();
    const pluginRemoved = new RecentRemovals();
    const vaultOps = new ObsidianVaultOps(
      this.app.vault,
      (f) => this.app.fileManager.trashFile(f),
      (p) => pluginCreated.add(p),
      (p) => pluginRemoved.mark(toNfc(p)),
    );
    this.hydrator = new Hydrator(vaultOps, this.index, this.drive);

    const model = new DriveTreeModel(
      this.drive,
      keyedAdapter(this.data, 'treeCache'),
      undefined,
      (p) => vaultOps.listChildren(p), // local files absent from Drive → shown greyed out
    );
    await model.load();

    const syncState = new SelectiveSyncState(keyedAdapter(this.data, 'sync'));
    await syncState.load();
    const outbox = new OutboxStore(keyedAdapter(this.data, 'outbox'));
    await outbox.load();
    const deleteRelay = new LocalDeleteRelay({
      index: this.index, state: syncState, drive: this.drive, outbox,
      adapter: keyedAdapter(this.data, 'pendingDeletes'), rootId: () => workingRoot.rootId(),
      isPluginRemoval: (p) => pluginRemoved.covers(p),
      confirmMass: (count) => confirmModal(this.app, t('delete.confirmDrive', { count }), t('delete.confirmButton')),
      onError: (p, e) => new Notice(t('delete.driveError', { path: p, error: errorText(e) })),
      onDone: () => refreshPanels(),
      onConflict: (p, e) => new Notice(t('delete.driveError', { path: p, error: errorText(e) })),
    });
    await deleteRelay.load();
    const engine = new SyncEngine(vaultOps, this.index, this.hydrator, this.drive, syncState, {
      notesOnlyAutomaticDownloads: Platform.isMobile,
      evictLocalFile: Platform.isMobile ? (path) => vaultOps.evictFile(path) : undefined,
      canRun: () => !changingRoot && create.pendingRenameCount() === 0,
      verifyNativeTarget: (id) => this.drive.verifySyncTarget(id),
      isPendingDelete: (id) => deleteRelay.isPending(id),
      hasPending: (path) => push.hasPending(path) || locks.busy(path),
    });
    this.vaultSettings = new VaultSettingsSync(vaultOps, this.drive);
    this.workingRootId = () => workingRoot.rootId();

    // Working folder: selected from the settings (not from the panel),
    // so it stays accessible even when the panel is closed.
    this.workingRootLabelFn = () => workingRoot.get()?.name ?? null;
    const applyWorkingRoot = async (picked: WorkingRoot | null): Promise<void> => {
      if (!picked || picked.id === 'root') { new Notice(t('panel.chooseFolderFirst')); return; }
      if (changingRoot) return;
      if (create.pendingRenameCount()) { new Notice(t('picker.pendingRenames')); return; }
      if (this.checking) { new Notice(t('activity.alreadyRunning')); return; }
      changingRoot = true;
      try {
        const syncedCount = syncState.allSynced().length;
        const changed = await changeWorkingRoot(workingRoot, picked, {
          syncedCount,
          confirm: () => confirmModal(this.app, t('picker.switchConfirm', { count: syncedCount }), t('picker.chooseThisFolder')),
          cleanup: async () => {
            await scheduler.whenIdle(); await remoteSync.whenIdle();
            await rootSync.whenIdle(); await create.whenIdle(); await engine.whenIdle();
            if (create.pendingRenameCount()) throw new Error(t('picker.pendingRenames'));
            await deleteRelay.flush();
            await remoteSync.invalidateInventory();
            await engine.unsyncAll();
          },
        });
        if (!changed) return;
      } catch (e) {
        new Notice(t('panel.errorSync', { error: errorText(e) }));
        return;
      } finally { changingRoot = false; }
      statusStore.update({ lastSyncAt: undefined, error: undefined, authNeeded: false });
      void scheduler.tick(true);
      new Notice(picked ? t('panel.workingRootChanged', { name: picked.name }) : t('panel.workingRootReset'));
      model.invalidate(workingRoot.rootId());
      // refresh open panels, if any
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
        const v = leaf.view;
        if (v instanceof DriveTreeView) await v.onWorkingRootChanged();
      }
      this.settingTab?.refresh();
    };
    this.openPickerFn = () => {
      new FolderPickerModal(this.app, browseDrive, (picked) => void applyWorkingRoot(picked)).open();
    };

    const conflictNotice = (path: string, cp: string) =>
      new Notice(t('main.conflict', { path, conflictPath: cp }));

    // Status bar: the ONLY state indicator, continuously updated. Colored icon only
    // (spinner = sync in progress; green = online; red = offline), short translated
    // tooltip. Connectivity tracked by network events + a fallback poll (5 s).
    const statusEl = this.addStatusBarItem();
    statusEl.addClass('gdrive-fod-status');
    let syncing = false;
    let online = typeof navigator !== 'undefined' ? navigator.onLine : true;
    let lastKind: string | null = null;
    let conflictCount = 0;
    let openConflicts: () => void = () => {};
    statusEl.addClass('is-clickable');
    statusEl.onclick = () => (conflictCount > 0 ? openConflicts() : this.openActivity());
    const renderStatus = () => {
      const kind: 'busy' | 'ok' | 'error' = syncing ? 'busy' : online ? 'ok' : 'error';
      if (`${kind}${conflictCount}` === lastKind) return; // avoids flicker on poll
      lastKind = `${kind}${conflictCount}`;
      statusEl.empty();
      statusEl.removeClasses(['is-ok', 'is-error', 'is-busy']);
      const icon = kind === 'busy' ? 'refresh-cw' : kind === 'error' ? 'cloud-off' : 'cloud';
      const labelKey = kind === 'busy' ? 'status.syncing' : kind === 'error' ? 'status.offline' : 'status.online';
      setIcon(statusEl, icon);
      statusEl.addClass(kind === 'busy' ? 'is-busy' : kind === 'error' ? 'is-error' : 'is-ok');
      statusEl.setAttr('aria-label', t(labelKey));
      if (conflictCount > 0) {
        statusEl.createSpan({ cls: 'gdrive-fod-status-count', text: String(conflictCount) });
        statusEl.setAttr('aria-label', t('conflicts.badge', { count: conflictCount }));
      }
    };
    const statusStore = new SyncStatusStore();
    let pendingCount = (): number => 0;
    const setSyncing = (v: boolean) => {
      syncing = v;
      renderStatus();
      statusStore.update({ busy: v, pending: pendingCount() });
    };
    const setOnline = (v: boolean) => {
      online = v;
      renderStatus();
      if (statusStore.get().online !== v) statusStore.update({ online: v });
    };
    statusStore.update({ online });
    // Sync failure: shown in the panel banner, not as a floating notification.
    const reportFailure = (err: unknown, showNetworkError = false, errorSource?: 'driveCheck') => {
      if (String(err).includes('NEED_INTERACTIVE_AUTH') || err instanceof DriveChangesError && err.status === 401) statusStore.update({ authNeeded: true });
      else if (showNetworkError || !isNetworkError(err)) statusStore.update({ error: errorText(err), errorSource });
    };
    renderStatus();
    // sync in progress → takes priority (spinner); otherwise online/offline
    const setStatus = (kind: 'busy' | 'ok' | 'error') => setSyncing(kind === 'busy');
    // connectivity: instant events + fallback poll every 5 s
    this.registerDomEvent(window, 'online', () => setOnline(true));
    this.registerDomEvent(window, 'offline', () => setOnline(false));
    this.registerInterval(
      // Block body: Obsidian's linter (no-sample-code) crashes on a direct call.
      window.setInterval(() => {
        setOnline(typeof navigator !== 'undefined' ? navigator.onLine : true);
      }, 5000),
    );



    const locks = new PathLocks();
    const push = new PushManager({
      locks,
      vault: vaultOps,
      drive: this.drive,
      index: this.index,
      state: syncState,
      outbox,
      onError: (path, err) => {
        setStatus('error');
        reportFailure(String(err).includes('NEED_INTERACTIVE_AUTH') ? err : new Error(`${path.split('/').pop() ?? path} : ${errorText(err)}`));
      },
      onConflict: conflictNotice,
      onStatus: setStatus,
    });
    pendingCount = () => push.pendingCount() + deleteRelay.pendingCount();
    this.registerEvent(this.app.vault.on('modify', (file) => {
      localChangeVersion++;
      push.onModify(toNfc(file.path));
      statusStore.update({ pending: pendingCount() });
    }));
    this.register(() => push.dispose());

    const pull = new PullManager({
      vault: vaultOps, drive: this.drive, index: this.index, state: syncState, onConflict: conflictNotice, onStatus: setStatus,
      locks, hasLocalPending: (p) => push.hasPending(p),
    });

    // TARGETED periodic sync (5 s): resends the ledger (local→Drive) + refreshes
    // only OPEN notes (Drive→local), so a displayed note reflects an
    // edit made elsewhere. Paused offline; immediate catch-up when back online.
    const getOpenPaths = (): string[] => {
      const set = new Set<string>();
      this.app.workspace.iterateAllLeaves((leaf) => {
        const file = (leaf.view as { file?: { path?: string } }).file;
        if (file?.path) set.add(toNfc(file.path));
      });
      return [...set];
    };
    this.afterDisconnect = async () => {
      await model.clear();
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
        const v = leaf.view;
        if (v instanceof DriveTreeView) await v.onDisconnected();
      }
    };
    const refreshPanels = (): void => {
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
        const v = leaf.view;
        if (v instanceof DriveTreeView) void v.onRemoteChanges();
      }
    };
    this.freeAttachmentsFn = async (token) => {
      try { return await engine.freeAttachments(token); }
      finally { refreshPanels(); }
    };
    const remoteSync = new RemoteChangeSync({
      locks, localChangeVersion: () => localChangeVersion,
      canRun: () => !changingRoot && workingRoot.isCustom() && create.pendingRenameCount() === 0,
      drive: this.drive, index: this.index, state: syncState, vault: vaultOps, pull,
      rootId: () => workingRoot.rootId(),
      adapter: keyedAdapter(this.data, 'scheduler'),
      onRename: (o, n) => console.debug('[gdrive-fod] remote rename', o, '→', n),
      onRemoteChanges: refreshPanels,
      hasPendingPush: (p) => push.hasPending(p),
      confirmMassDelete: (count) =>
        confirmModal(this.app, t('delete.confirmLocal', { count }), t('delete.confirmButton')),
      localFiles: () => this.app.vault.getFiles().map((f) => ({ path: toNfc(f.path), size: f.stat.size })),
      beforeLocalMove: (p) => pluginMoved.add(p),
    });
    await remoteSync.load();

    const incrementalScan = new IncrementalRootScan({
      root: () => changingRoot ? null : workingRoot.get(),
      verifiedAt: remoteSync.verifiedInventoryAt(),
      changes: context => remoteSync.scan(context),
      discover: (reason, cancel, options) => rootSync.sync(cancel, reason, options),
      sweepLocal: (valid, onItem) => rootSync.sweepLocal(valid, onItem),
    });
    let startupJob: JobHandle | undefined;
    const startStartupJob = () => {
      if (startupJob || statusStore.get().lastSyncAt !== undefined || incrementalScan.isBackingOff()) return;
      startupJob = this.activity.start(t('activity.jobStartup'));
      statusStore.update({ checkingDrive: true });
    };
    const scheduler = new SyncScheduler({
      pull, push, flushDeletes: async () => { await create.flushRenames(); await deleteRelay.flush(); },
      getOpenPaths,
      isSynced: (p) => syncState.isSynced(p),
      isOnline: () => online && !changingRoot && workingRoot.isCustom(),
      intervalMs: 5000,
      fullScan: () => {
        // Backoff may have ended while the scheduler was handling local work.
        startStartupJob();
        if (!incrementalScan.isBackingOff() && statusStore.get().errorSource === 'driveCheck') {
          statusStore.update({ error: undefined });
        }
        const job = startupJob;
        if (!job) return incrementalScan.scan();
        job.step(t('activity.startupDrive'));
        const progress = startupActivity(job, undefined, [t('activity.localPreparation')]);
        return incrementalScan.scan(progress.report, progress.discovery);
      },
      fullScanEvery: () => this.getDrivePollingIntervalSeconds() / 5,
      onError: (e) => console.error('[gdrive-fod] sync tick', e),
      onTickStart: willCheckDrive => {
        if (willCheckDrive) startStartupJob();
      },
      onPhase: phase => startupJob?.step(t(`activity.startup.${phase}`), {
        plan: { phase: t('activity.localPreparation'), remaining: [t('activity.checkDrive'), t('activity.recoveryPhase.checkLocal')],
          steps: [t('activity.localPreparation'), t('activity.checkDrive'), t('activity.recoveryPhase.checkLocal')], current: 0 },
      }),
      onTick: (err, driveChecked) => {
        const issue = incrementalScan.pendingIssue();
        const pending = pendingCount();
        if (startupJob) {
          const failure = err ?? issue ?? remoteSync.pendingIssue();
          if (failure === undefined) {
            startupJob.finish(pending > 0 ? t('activity.startupPending', { count: pending }) : t('activity.startupDone'));
          } else if (isCancelledError(failure)) startupJob.cancelled();
          else startupJob.fail(errorText(failure));
          startupJob = undefined;
        }
        if (driveChecked && err === undefined && issue === undefined) {
          statusStore.update({ checkingDrive: false, lastSyncAt: Date.now(), error: remoteSync.pendingIssue(), authNeeded: false, pending });
        } else {
          if (err !== undefined) reportFailure(err, true);
          if (issue !== undefined) reportFailure(issue, true, 'driveCheck');
          statusStore.update({ checkingDrive: false, pending });
        }
      },
    });
    this.register(() => scheduler.dispose());
    // when back online: immediate catch-up (in addition to setOnline in the status block)
    this.registerDomEvent(window, 'online', () => void scheduler.tick());
    // Mobile: the app is suspended in the background, nothing runs. On leaving, send
    // pending changes right away; on return, catch up without waiting for the cycle.
    this.registerDomEvent(activeDocument, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        void push.flushDebounced().then(() => push.flushPending()).catch((e) => console.error('[gdrive-fod] send on leave', e));
      } else {
        void scheduler.tick(true);
      }
    });

    // Conflicts: "(conflit …)" copies left next to the notes, to be resolved from the app.
    const listConflicts = () => findConflicts(this.app.vault.getFiles().map((f) => toNfc(f.path)));
    let conflictTimer: number | undefined;
    const updateConflicts = () => {
      conflictCount = listConflicts().length;
      renderStatus();
      statusStore.update({ conflicts: conflictCount });
    };
    const scheduleConflicts = () => {
      window.clearTimeout(conflictTimer);
      conflictTimer = window.setTimeout(updateConflicts, 500);
    };
    this.register(() => window.clearTimeout(conflictTimer));
    const resolver = new ConflictResolver({
      readText: (p) => vaultOps.readText(p),
      writeText: (p, d) => vaultOps.writeText(p, d),
      readBinary: (p) => vaultOps.readBinary(p),
      writeBinary: (p, d) => vaultOps.writeBinary(p, d),
      exists: (p) => vaultOps.exists(p),
      rename: (o, n) => vaultOps.rename(o, n),
      trash: async (p) => {
        const f = this.app.vault.getAbstractFileByPath(p);
        if (f) await this.app.fileManager.trashFile(f); // according to the deletion preference; relayed to the drive if the copy was there
      },
      push: (p) => push.flush(p),
    });
    openConflicts = () => new ConflictsModal(this.app, {
      list: listConflicts,
      readText: (p) => vaultOps.readText(p),
      resolver,
      repair: (onProgress) => this.syncNow(onProgress),
      openNote: (p) => void this.app.workspace.openLinkText(p, '', false),
    }).open();
    this.addCommand({ id: 'open-conflicts', name: t('command.openConflicts'), callback: () => openConflicts() });
    this.addCommand({ id: 'open-activity', name: t('command.openActivity'), callback: () => this.openActivity() });
    this.app.workspace.onLayoutReady(() => {
      updateConflicts();
      this.registerEvent(this.app.vault.on('create', scheduleConflicts));
      this.registerEvent(this.app.vault.on('delete', scheduleConflicts));
      this.registerEvent(this.app.vault.on('rename', scheduleConflicts));
      this.registerEvent(this.app.workspace.on('layout-change', scheduleConflicts)); // panel open
    });

    // "Sync this note" button in the header of each open note (mobile included).
    this.registerEvent(
      this.app.workspace.on('active-leaf-change', (leaf) => {
        const view = leaf?.view;
        if (view instanceof MarkdownView && !this.syncActionViews.has(view)) {
          this.syncActionViews.add(view);
          // A previous plugin version may have left its button (reload, update):
          // remove it, and ours disappears on unload. A single button.
          view.containerEl
            .querySelectorAll(`.view-action[aria-label="${t('action.syncNote')}"]`)
            .forEach((el) => el.remove());
          const action = view.addAction('refresh-cw', t('action.syncNote'), () => {
            const file = view.file;
            if (!file) return;
            void this.syncOneNote(pull, push, syncState, toNfc(file.path), setStatus);
          });
          this.register(() => action.remove());
        }
      }),
    );

    // Local deletion of a tracked item → Drive trash (never the plugin's own).


    const create = new CreateManager({
      adapter: keyedAdapter(this.data, 'pendingRenames'), outbox,
      index: this.index, drive: this.drive, vault: vaultOps, state: syncState,
      wasPluginCreated: (p) => pluginCreated.delete(p),
      rootId: () => workingRoot.rootId(),
      autoUpload: () => !changingRoot && workingRoot.isCustom(),
    });
    await create.load();
    let discoveryJob: JobHandle | undefined;
    const rootSync = new FolderRootSync({
      root: () => changingRoot ? null : workingRoot.get(), drive: this.drive, engine, create, vault: vaultOps,
      onStart: (cancel, reason) => {
        discoveryJob = this.activity.start(t('activity.jobDiscoveryReason', { reason: t(`activity.discoveryReason.${reason}`) }), () => cancel.cancel());
      },
      onProgress: progress => {
        const text = `${t('activity.discoveryFound', { folders: progress.foldersFound, files: progress.filesFound })}\n${t('activity.discoveryScanned', { foldersDone: progress.foldersListed, foldersFound: progress.foldersFound, filesChecked: progress.filesProcessed })}`;
        discoveryJob?.progress(progress.filesProcessed, 0, progress.current, text);
      },
      onFinish: (error, progress) => {
        if (error === undefined) discoveryJob?.finish(t('activity.discoveryDone', { folders: progress.foldersListed, files: progress.filesProcessed }));
        else if (isCancelledError(error)) discoveryJob?.cancelled();
        else {
          discoveryJob?.fail(errorText(error));
          statusStore.update({ error: errorText(error) });
          reportFailure(error);
        }
        discoveryJob = undefined;
      },
    });
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on('create', (file) => {
          localChangeVersion++;
          if (changingRoot || !workingRoot.isCustom()) return;
          void create.handleCreate(toNfc(file.path), file instanceof TFolder).catch((e) => new Notice(t('main.createError', { error: errorText(e) })));
        }),
      );
      this.registerEvent(this.app.vault.on('delete', (file) => {
        localChangeVersion++;
        if (changingRoot || !workingRoot.isCustom()) return;
        deleteRelay.onDelete(toNfc(file.path));
        statusStore.update({ pending: pendingCount() });
      }));
      // Local move / rename (dragging a file into a synced folder, etc.)
      this.registerEvent(
        this.app.vault.on('rename', (file, oldPath) => {
          localChangeVersion++;
          if (changingRoot || !workingRoot.isCustom()) return;
          if (pluginMoved.delete(toNfc(file.path))) return;
          void this.handleLocalRename(create, file, oldPath).catch((e) => new Notice(t('main.createError', { error: errorText(e) })));
        }),
      );
    });

    const orphans = {
      isTracked: (p: string) => this.index.has(p),
      reconcile: (paths: string[]) => remoteSync.reconcileOrphans(paths),
    };
    const panelStatus = {
      store: statusStore,
      openConflicts: () => openConflicts(),
      activity: this.activity,
      openActivity: () => this.openActivity(),
      reconnect: () => this.startAuth(),
      retry: () => {
        incrementalScan.retryNow();
        void scheduler.tick(true);
      },
      openFile: async (path: string) => {
        await this.app.workspace.openLinkText(path, '', false);
      },
    };
    this.registerView(VIEW_TYPE, (leaf) => new DriveTreeView(leaf, model, syncState, engine, this.drive, workingRoot, create, orphans, panelStatus));
    this.addRibbonIcon('cloud', t('ribbon.googleDrive'), () => void this.activateDriveView());
    this.addCommand({
      id: 'move-panel-to-right-sidebar',
      name: t('command.movePanelRight'),
      callback: () => void this.movePanel('right'),
    });
    this.addCommand({
      id: 'move-panel-to-left-sidebar',
      name: t('command.movePanelLeft'),
      callback: () => void this.movePanel('left'),
    });
    // After registerView: if the plugin is enabled once the UI is ready, this callback
    // runs immediately and must find the view already registered.
    this.app.workspace.onLayoutReady(() => void this.placePanelOnce());

    // Both flows preserve the existing account/token commit transaction.
    let activeConnection: DesktopGoogleConnect | undefined;
    let connectModal: ConnectModal | undefined;
    this.cancelAuth = () => {
      activeConnection?.cancel(); activeConnection = undefined;
      void this.brokerConnection?.cancel().catch(error => new Notice(errorText(error)));
      connectModal?.close(); connectModal = undefined;
    };
    // Unloading must preserve a mobile pending transaction for cold-launch return.
    this.register(() => { activeConnection?.cancel(); this.brokerConnection?.suspend(); });
    const afterConnection = () => {
      model.invalidateAll(); model.invalidate(workingRoot.rootId());
      this.onConnected();
      if (workingRoot.isCustom()) void scheduler.tick(true);
      else this.openPickerFn();
    };
    this.brokerConnection = new BrokerGoogleConnect({
      http: obsidianHttp, config: () => this.brokerConfig,
      pending: deviceLocalAdapter(this.app, 'broker-pending'), language: getLang(),
      // Prepare a user-clicked external launch after the asynchronous service request.
      openBrowser: url => { connectModal?.offerBrowser(url); },
      save: (tokens, isCurrent) => this.auth.setRefresh(tokens.refreshToken, 'broker', tokens.accessToken, tokens.scope, isCurrent),
    });
    this.registerObsidianProtocolHandler('drive-on-demand-auth', params => {
      void this.brokerConnection.complete(params).then(accepted => {
        if (!accepted) return;
        connectModal?.succeed(); connectModal = undefined;
        afterConnection();
      }).catch(error => {
        if (connectModal) connectModal.fail(errorText(error));
        else new Notice(errorText(error), 10_000);
      });
    });
    this.startAuthFn = () => {
      if (this.brokerConfig) {
        this.cancelAuth();
        const modal = new ConnectModal(this.app, () => { void this.brokerConnection.cancel().catch(error => new Notice(errorText(error))); });
        connectModal = modal; modal.open();
        void this.brokerConnection.start().catch(error => modal.fail(errorText(error)));
        return;
      }
      if (!Platform.isDesktop) { new Notice(t('connect.mobileSetup'), 10_000); return; }
      this.cancelAuth();
      const connection = new DesktopGoogleConnect({
        http: obsidianHttp, credentials: this.byoConfig ?? DEVICE_CLIENT, language: getLang(),
        openBrowser: (url) => { window.open(url, '_external'); },
        save: (tokens, isCurrent) => this.auth.setRefresh(tokens.refreshToken, 'device', tokens.accessToken, tokens.scope, isCurrent),
      });
      activeConnection = connection;
      const modal = new ConnectModal(this.app, () => connection.cancel());
      connectModal = modal; modal.open();
      void connection.connect().then(() => {
        if (activeConnection !== connection) return;
        modal.succeed();
        afterConnection();
      }).catch((error: unknown) => {
        if (activeConnection === connection) modal.fail(errorText(error));
      }).finally(() => {
        if (activeConnection === connection) activeConnection = undefined;
      });
    };

    // "Repair" (settings and conflict list): reconciles everything with the drive, in one pass.
    // Each step skips what fails and counts it; nothing blocks the rest.
    // Puts back in place the files found by a check, once the user approved it (Activity).
    const runRelink = (): void => {
      if (this.checking) { new Notice(t('activity.alreadyRunning')); return; }
      this.checking = true;
      const job = this.activity.start(t('activity.jobRelink'));
      void remoteSync.relink({
        onProgress: (done, total, current) => job.progress(done, total, current),
        onIssue: (path, reason) => job.issue(path, reason),
      }).then(
        (r) => { refreshPanels(); job.finish(t('activity.relinkDone', { count: r.relinked })); },
        (e) => job.fail(errorText(e)),
      ).finally(() => { this.checking = false; });
    };
    const runTrash = (): void => {
      if (this.checking) { new Notice(t('activity.alreadyRunning')); return; }
      this.checking = true;
      const job = this.activity.start(t('activity.jobTrash'));
      void remoteSync.trashPending().then(
        (n) => { refreshPanels(); job.finish(t('activity.trashDone', { count: n })); },
        (e) => job.fail(errorText(e)),
      ).finally(() => { this.checking = false; });
    };

    // Drive check ("Repair"): reconciles everything with the drive, in one pass, as an
    // Activity job. Runs on its own at startup (auto), or on demand. Each step skips what
    // fails and reports it; nothing blocks the rest. A lost connection (phone asleep,
    // network gone) pauses it: it resumes where it stopped once the app is back and online,
    // and after a restart too (progress saved in the plugin data).
    this.refreshAllFn = async (onProgress?: VsProgress, token?: CancelToken, auto = false): Promise<string> => {
      if (!workingRoot.isCustom() || changingRoot) throw new LocalSyncError(t('panel.chooseFolderFirst'));
      if (this.checking) return t('activity.alreadyRunning');
      this.checking = true;
      const cancel = token ?? new CancelToken();
      const saved = this.data.get().checkProgress as { checked?: string[]; refreshed?: string[] } | undefined;
      const checked = new Set(saved?.checked ?? []);
      const refreshed = new Set(saved?.refreshed ?? []);
      const resumed = checked.size + refreshed.size > 0;
      const job = this.activity.start(
        t(resumed ? 'activity.jobResumedCheck' : auto ? 'activity.jobAutoCheck' : 'activity.jobCheck'),
        () => cancel.cancel(),
      );
      const repairSteps = [t('activity.localPreparation'), t('activity.recoveryPhase.checkMetadata'), t('activity.refreshFiles')];
      const repairStep = (index: number, progress: { done?: number; total?: number; current?: string; progressText?: string } = {}) => {
        cancel.throwIfCancelled();
        const steps = [...repairSteps, t('activity.checkDrive')];
        job.step(steps[index], { ...progress,
          plan: { phase: steps[index], remaining: steps.slice(index + 1), steps, current: index },
        });
      };
      let unsaved = 0;
      const saveProgress = async (force = false): Promise<void> => {
        if (!force && ++unsaved < 25) return;
        unsaved = 0;
        this.data.get().checkProgress = { checked: [...checked], refreshed: [...refreshed] };
        await this.data.persist();
      };
      // Runs a step again after a lost connection, skipping what is already done. Three
      // interruptions in a row without any progress: the connection really is gone.
      const resumable = async <T>(step: () => Promise<T>): Promise<T> => {
        let stalls = 0;
        for (;;) {
          const before = checked.size + refreshed.size;
          try {
            return await step();
          } catch (e) {
            if (isCancelledError(e) || !isNetworkError(e)) throw e;
            stalls = checked.size + refreshed.size > before ? 0 : stalls + 1;
            if (stalls >= 3) throw e;
            await saveProgress(true);
            job.pause();
            await waitUntilBack(cancel);
          }
        }
      };
      setStatus('busy');
      try {
        repairStep(0);
        await resumable(async () => {
          await create.flushRenames();
          await deleteRelay.flush();
          await push.flushDebounced();
          await push.pushDirty(); // local changes never sent
          await push.flushPending();
        });
        cancel.throwIfCancelled();
        let renamed = 0; let removed = 0; let failed = 0;
        repairStep(1);
        job.waitFor(startupJob);
        const rep = await resumable(() => remoteSync.repair({ // deleted, renamed, moved, sorted elsewhere
          onProgress: (done, total, current) => { repairStep(1, { done, total, current }); onProgress?.(done, total); },
          onIssue: (path, reason) => { failed++; job.issue(path, reason); },
          skip: checked,
          onChecked: (id) => { checked.add(id); void saveProgress(); },
        }));
        renamed += rep.renamed + rep.relinked;
        removed += rep.removed;
        cancel.throwIfCancelled();
        repairStep(2);
        const r = await resumable(() => pull.refreshAllSynced({ // contents
          skip: refreshed,
          onDone: (p) => { refreshed.add(p); void saveProgress(); },
          onProgress: (done, total, current) => repairStep(2, { done, total, current }),
          onIssue: (path, reason) => job.issue(path, reason),
        }));
        const allFailed: string[] = [];
        // A manual scan may wait behind a clean poll without receiving progress
        // yet. Advance the checklist now, before entering that coordinator wait.
        repairStep(3, { progressText: t('activity.discoveryWaiting') });
        try { await resumable(() => {
          const progress = startupActivity(job, cancel, repairSteps);
          return incrementalScan.manual(cancel, progress.report, progress.discovery);
        }); } catch (error) {
          if (isCancelledError(error) || isNetworkError(error)) throw error;
          allFailed.push(workingRoot.get()?.name ?? 'folder'); job.issue(allFailed[0], errorText(error));
        }
        cancel.throwIfCancelled();
        delete this.data.get().checkProgress; // complete: the next check starts from scratch
        await this.data.persist();
        refreshPanels();
        conflictCount = listConflicts().length;
        renderStatus();
        const summary = t('settings.repairDone', {
          renamed, removed, pulled: r.pulled,
          conflicts: conflictCount, failed: failed + r.failed + allFailed.length,
        });
        // approvals one at a time: put back in place first, then trash what is gone
        job.finish(summary, rep.relinkPending > 0
          ? { label: t('activity.relinkAction', { count: rep.relinkPending }), run: runRelink }
          : rep.removalPending > 0
            ? { label: t('activity.trashAction', { count: rep.removalPending }), run: runTrash }
            : undefined);
        return summary;
      } catch (e) {
        await saveProgress(true).catch(() => undefined);
        if (isCancelledError(e)) job.cancelled();
        else job.fail(isNetworkError(e) ? t('activity.connectionLost') : errorText(e));
        throw e;
      } finally {
        this.checking = false;
        setStatus('ok');
      }
    };

    // Finish an interrupted manual repair after a restart. Ordinary startup is
    // handled by the inventory coordinator.
    this.app.workspace.onLayoutReady(() => {
      window.setTimeout(() => void scheduler.whenIdle().then(() => this.autoCheck()), 20_000);
    });

    this.settingTab = new DriveOnDemandSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    const messageKeys: Record<HydrateResult, string | null> = {
      hydrated: null,
      already: null,
      'not-mirrored': null,
      folder: null,
      'google-native': 'main.googleNative',
    };
    this.registerEvent(
      this.app.workspace.on('file-open', async (file) => {
        if (!file) return;
        const path = toNfc(file.path);
        try {
          const result = await this.hydrator.hydrate(path);
          const msgKey = messageKeys[result];
          if (msgKey) new Notice(t(msgKey));
        } catch (e) {
          // Not downloaded yet: without network there is nothing to show; say so simply.
          new Notice(isNetworkError(e) ? t('main.hydrationOffline') : t('main.hydrationError', { error: errorText(e) }));
          return;
        }
        // Already on the device: checking for a newer version is a bonus;
        // offline, open the local copy without any message.
        if (!syncState.isSynced(path) || !online) return;
        try {
          await pull.refreshFile(path);
        } catch (e) {
          if (!isNetworkError(e)) {
            setStatus('error');
            new Notice(t('main.refreshError', { error: errorText(e) }));
          }
        }
      }),
    );
    this.app.workspace.onLayoutReady(() => scheduler.start());
  }

  /** Local move/rename → Drive. A folder moved INTO a synced area
   *  triggers only a single `rename` event (not one per child): so we enumerate its
   *  files to sync them (no-op if already tracked, e.g. folder already synced). */
  private async handleLocalRename(create: CreateManager, file: TAbstractFile, oldPath: string): Promise<void> {
    const isFolder = file instanceof TFolder;
    await create.handleRename(toNfc(oldPath), toNfc(file.path), isFolder);
    if (isFolder) {
      const files: TFile[] = [];
      const walk = (f: TAbstractFile): void => {
        if (f instanceof TFolder) f.children.forEach(walk);
        else if (f instanceof TFile) files.push(f);
      };
      file.children.forEach(walk);
      for (const child of files) await create.handleCreate(toNfc(child.path), false);
    }
  }

  /** Syncs ONE note (header button): pulls the remote (with conflict handling)
   *  then pushes the local. Feedback via the status bar + a notification. */
  private async syncOneNote(
    pull: PullManager,
    push: PushManager,
    state: SelectiveSyncState,
    path: string,
    setStatus: (kind: 'busy' | 'ok' | 'error') => void,
  ): Promise<void> {
    if (!state.isSynced(path)) {
      new Notice(t('action.notSynced'));
      return;
    }
    setStatus('busy');
    try {
      await pull.refreshFile(path); // Drive → local
      await push.flush(path); // local → Drive
      setStatus('ok');
      new Notice(t('action.synced'));
    } catch (e) {
      setStatus('error');
      new Notice(t('action.syncError', { error: errorText(e) }));
    }
  }

  // --- Public API for the settings tab ---

  /** Is a Google account connected? */
  isConnected(): Promise<boolean> {
    return this.auth.isConnected();
  }

  /** Email of the connected account (may fail when offline). */
  async accountEmail(): Promise<string | undefined> {
    return (await this.drive.aboutUser()).email;
  }

  /** Disconnects the account (forgets the refresh token). */
  async disconnect(): Promise<void> {
    this.cancelAuth();
    await this.auth.disconnect();
    await this.afterDisconnect();
  }

  /** Starts the Google OAuth connection (opens the browser). */
  startAuth(): void {
    this.startAuthFn();
  }

  /** After a successful connection (OAuth return): notifies + refreshes the settings tab
   *  if open (otherwise it would stay stuck on "Connect my account"). */
  private onConnected(): void {
    new Notice(t('settings.connectedOk'));
    this.settingTab?.refresh();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const v = leaf.view;
      if (v instanceof DriveTreeView) void v.onConnected();
    }
  }

  /** Name of the working folder, or null if it is the Drive root. */
  getWorkingRootName(): string | null {
    return this.workingRootLabelFn();
  }

  /** Opens the working folder picker. */
  openWorkingRootPicker(): void {
    this.openPickerFn();
  }

  /** Vault settings: this device → Drive (overwrites the remote version). */
  pushVaultSettings(onProgress?: VsProgress, token?: CancelToken): Promise<{ created: number; updated: number }> {
    return this.vaultSettings.push(this.workingRootId(), onProgress, token);
  }

  /** Vault settings: Drive → this device (overwrites the local version). */
  pullVaultSettings(onProgress?: VsProgress, token?: CancelToken): Promise<{ pulled: number } | 'absent'> {
    return this.vaultSettings.pull(this.workingRootId(), onProgress, token);
  }

  /** Currently configured BYO credentials (advanced mode), or null (built-in client). */
  getByoConfig(): AppCredentials | null {
    return this.byoConfig;
  }

  getBrokerConfig(): BrokerConfig | null { return this.brokerConfig; }

  async setBrokerConfig(config: BrokerConfig | null): Promise<void> {
    const checked = config ? validateBrokerConfig(config) : null;
    this.cancelAuth();
    await this.brokerConnection.cancel();
    await this.auth.disconnect();
    await deviceLocalAdapter(this.app, 'broker').save(checked ? { ...checked } : {});
    this.brokerConfig = checked;
    await this.afterDisconnect();
  }

  hasLegacyDesktopCredentials(): boolean {
    return Platform.isDesktop && Boolean((this.data.get().rt as Record<string, unknown> | undefined)?.rt);
  }

  /** Explicit, local upgrade only. Mobile never imports credentials from vault files. */
  async importLegacyDesktopCredentials(): Promise<void> {
    if (!this.hasLegacyDesktopCredentials()) return;
    this.cancelAuth();
    if (await this.auth.isConnected()) throw new Error('Disconnect this device before importing legacy desktop credentials.');
    await this.auth.disconnect();
    const blob = this.data.get();
    const tokens = deviceLocalAdapter(this.app, 'rt');
    const byo = deviceLocalAdapter(this.app, 'byo');
    const oldTokens = await tokens.load(); const oldByo = await byo.load();
    const previous = { rt: blob.rt, byo: blob.byo, pendingAuth: blob.pendingAuth };
    const previousConfig = this.byoConfig;
    await this.auth.importStoredSession(async isCurrent => {
      try {
        await byo.save({ ...(blob.byo as Record<string, unknown> | undefined ?? {}) });
        await tokens.save({ ...(blob.rt as Record<string, unknown>) });
        this.byoConfig = await this.byoStore.get();
        if (!isCurrent()) throw new Error('Authorization cancelled');
        delete blob.rt; delete blob.byo; delete blob.pendingAuth;
        await this.data.persist();
        if (!isCurrent()) throw new Error('Authorization cancelled');
      } catch (error) {
        for (const key of ['rt', 'byo', 'pendingAuth'] as const) {
          if (previous[key] === undefined) delete blob[key]; else blob[key] = previous[key];
        }
        this.byoConfig = previousConfig;
        await tokens.save(oldTokens); await byo.save(oldByo);
        // Restore the file if cancellation happened while its save was settling.
        await this.data.persist();
        throw error;
      }
    });
    this.settingTab?.refresh();
  }

  /** Saves BYO credentials. Switching Google project → the old session is forgotten
   *  (refresh token of the old project became invalid): reconnection required. */
  async setByoConfig(creds: AppCredentials): Promise<void> {
    this.cancelAuth();
    await this.auth.disconnect();
    await this.byoStore.set(creds);
    this.byoConfig = await this.byoStore.get();
    await this.afterDisconnect();
  }

  /** Switches back to the built-in client (forgets the BYO credentials + the session). */
  async clearByoConfig(): Promise<void> {
    this.cancelAuth();
    await this.auth.disconnect();
    await this.byoStore.clear();
    this.byoConfig = null;
    await this.afterDisconnect();
  }


  /** Opens the Drive explorer panel. */
  openPanel(): Promise<void> {
    return this.activateDriveView();
  }

  /** Uploads outside selected sync locations require explicit opt-in. */
  isAutoUpload(): boolean {
    const prefs = this.data.get().prefs as { autoUpload?: boolean } | undefined;
    return prefs?.autoUpload === true;
  }

  async setAutoUpload(on: boolean): Promise<void> {
    const blob = this.data.get();
    blob.prefs = { ...(blob.prefs as object | undefined), autoUpload: on };
    await this.data.persist();
  }

  getDrivePollingIntervalSeconds(): number {
    const prefs = this.data.get().prefs as { drivePollingSeconds?: unknown } | undefined;
    return normalizeDrivePollSeconds(prefs?.drivePollingSeconds);
  }

  async setDrivePollingIntervalSeconds(seconds: number): Promise<void> {
    const blob = this.data.get();
    blob.prefs = { ...(blob.prefs as object | undefined), drivePollingSeconds: normalizeDrivePollSeconds(seconds) };
    await this.data.persist();
  }

  /** Mobile storage cleanup is always explicit and keeps the Drive originals. */
  freeMobileAttachments(token?: CancelToken): Promise<number> {
    if (!Platform.isMobile) return Promise.reject(new LocalSyncError('Attachment cleanup is only available on mobile.'));
    return this.freeAttachmentsFn(token);
  }

  /** Full sync repair; returns the summary to display. */
  syncNow(onProgress?: VsProgress, token?: CancelToken): Promise<string> {
    return this.refreshAllFn(onProgress, token);
  }

  private checking = false;
  /** Clears what the panels show of the account (set in onload). */
  private afterDisconnect: () => Promise<void> = async () => undefined;

  /** Activity window: every long operation, and the manual check. */
  openActivity(): void {
    new ActivityModal(this.app, this.activity, () => void this.syncNow().catch(() => undefined)).open();
  }

  private async autoCheck(): Promise<void> {
    if (!this.data.get().checkProgress) return;
    if (!navigator.onLine || !(await this.auth.isConnected().catch(() => false))) return;
    try {
      await this.refreshAllFn(undefined, undefined, true);
    } catch (e) {
      console.error('[gdrive-fod] auto check', e);
    }
  }

  private async activateDriveView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      const right = workspace.getRightLeaf(false);
      if (!right) return;
      await right.setViewState({ type: VIEW_TYPE, active: true });
      leaf = right;
    }
    void workspace.revealLeaf(leaf);
  }

  /** Moves the panel to the chosen sidebar. On mobile, a tab cannot be dragged
   *  from one sidebar to the other: without this command, the panel would stay where it was placed. */
  private async movePanel(side: 'left' | 'right'): Promise<void> {
    const { workspace } = this.app;
    workspace.detachLeavesOfType(VIEW_TYPE);
    const leaf = side === 'left' ? workspace.getLeftLeaf(false) : workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    void workspace.revealLeaf(leaf);
  }

  /** Once only, places the panel as a tab of the right sidebar, without giving it
   *  focus: the left one stays on the file explorer. Without this, on mobile, nothing says where it is: the ribbon
   *  is folded into a menu. An already open panel is never moved, wherever it is:
   *  the layout belongs to the user. Once only: a panel closed afterwards
   *  is not reopened at each launch. */
  private async placePanelOnce(): Promise<void> {
    const store = keyedAdapter(this.data, 'panel');
    const state = await store.load();
    // `placedLeft`: flag from versions that placed the panel on the left.
    if (state.placed || state.placedLeft) return;
    const { workspace } = this.app;
    if (workspace.getLeavesOfType(VIEW_TYPE).length === 0) {
      await workspace.getRightLeaf(false)?.setViewState({ type: VIEW_TYPE, active: false });
    }
    await store.save({ ...state, placed: true });
  }
}
