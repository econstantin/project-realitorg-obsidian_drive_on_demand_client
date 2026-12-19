import { errorText } from '../util/error-text';
// src/panel/tree-view.ts
import { ItemView, WorkspaceLeaf, Notice, setIcon } from 'obsidian';
import { runningJobStatusText, statusLine, type SyncStatusStore } from './sync-status';
import type { ActivityStore } from './activity';

/** What the panel shows and triggers around synchronization (provided by the plugin). */
export interface PanelStatusSource {
  store: SyncStatusStore;
  openConflicts(): void;
  activity: ActivityStore;
  openActivity(): void;
  reconnect(): void;
  retry(): void;
  openFile(path: string): Promise<void>;
}
import { DriveTreeModel, type TreeNode } from './tree-model';
import type { SelectiveSyncState } from './selective-sync-state';
import type { CreateManager } from './create-manager';
import { SyncEngine } from './sync-engine';
import { DriveClient, isGoogleNative } from '../drive/drive-client';
import { CancelToken, isCancelledError } from '../util/cancel-token';
import type { WorkingRootStore } from './working-root';
import { statusDot } from './status-dot';
import { SyncDetailsModal, type SyncDetailsController, type SyncStatus } from './sync-details-modal';
import { t } from '../i18n';
import { toNfc } from '../util/nfc';

export const VIEW_TYPE = 'gdrive-fod-tree';

export class DriveTreeView extends ItemView {
  private treeEl!: HTMLElement;
  private renderGeneration = 0;
  // NB: do NOT name this field `titleEl` — it is a reserved property of ItemView/View
  // in Obsidian (obsidian.d.ts). A class field with the same name overwrites it with `undefined`
  // at construction, and the view's internal open (`this.titleEl.setText(...)`) crashes
  // → "Cannot read properties of undefined (reading 'setText')", blank panel.
  private panelTitleEl!: HTMLElement;
  private refreshIconEl?: HTMLElement;
  private syncing = new Set<string>();
  private cancelTokens = new Map<string, CancelToken>();
  /** Files already processed (success or failure) within a folder sync that is still in
   *  progress — their spinner must disappear as soon as they finish, without waiting for
   *  syncing.delete(folder) at the very end of the whole operation. */
  private doneWithinSync = new Set<string>();
  /** Progress of a folder sync in progress, by root path (for the % display). */
  private syncProgress = new Map<string, { done: number; total: number }>();
  private accountEmail?: string;
  /** Last render found no Google account connected. */
  private signedOut = false;
  /** Files that failed during the last sync, by path of the synced node. */
  private failures = new Map<string, string[]>();
  private details?: SyncDetailsModal;
  /** Folders displayed from a stale cache during the last render (id → path). */
  private staleShown = new Map<string, string>();
  /** Drive parent of each displayed local-only item (null: local-only parent). */
  private localParents = new Map<string, string | null>();
  /** Items tracked but missing from the re-read drive, to check after the render. */
  private orphanCandidates = new Set<string>();
  /** Already checked since the last manual refresh: never rechecked on every render. */
  private orphansChecked = new Set<string>();

  constructor(
    leaf: WorkspaceLeaf,
    private model: DriveTreeModel,
    private state: SelectiveSyncState,
    private engine: SyncEngine,
    private drive: DriveClient,
    private workingRoot: WorkingRootStore,
    private create: CreateManager,
    /** Items still tracked but gone from the drive (deleted before the plugin applied
     *  the deletions, or while it was stopped). */
    private orphans?: { isTracked(path: string): boolean; reconcile(paths: string[]): Promise<void> },
    private statusSource?: PanelStatusSource,
  ) {
    super(leaf);
  }

  private bandEl?: HTMLElement;
  private bandParts?: {
    root: HTMLElement;
    icon: HTMLElement;
    text: HTMLElement;
    actions: HTMLElement;
    counts: HTMLElement;
    bar: HTMLElement;
    fill: HTMLElement;
    actionsKey?: string;
    countsText?: string;
    iconName?: string;
  };

  /** Status banner at the top of the panel: on mobile, the only place to see the synchronization. */
  private renderBand(): void {
    const el = this.bandEl;
    const src = this.statusSource;
    if (!el || !src) return;
    const snap = src.store.get();
    const running = src.activity.running();
    const awaiting = src.activity.awaiting();
    let line = statusLine(snap, Date.now());
    if (this.signedOut) line = { tone: 'warn', text: t('band.signedOut') };
    else if (snap.online && running && !snap.authNeeded && line.tone !== 'error') {
      line = running.paused
        ? { tone: 'warn', text: t('band.paused', { title: running.title }) }
        : { tone: 'busy', text: runningJobStatusText(running) };
    } else if (awaiting?.action && line.tone === 'ok') {
      line = { tone: 'warn', text: awaiting.action.label };
    }
    const recovery = running?.plan && line.tone === 'busy';
    const discoveryLines = line.tone === 'busy' && line.text.includes('\n')
      ? line.text.split('\n') : line.tone === 'error' && running?.plan && snap.online && !snap.authNeeded
        ? [line.text, ...runningJobStatusText(running).split('\n')] : undefined;
    let parts = this.bandParts;
    if (parts?.root !== el) {
      el.empty();
      const icon = el.createSpan({ cls: 'gdrive-fod-band-icon' });
      const text = el.createSpan({ cls: 'gdrive-fod-band-text' });
      const actions = el.createDiv({ cls: 'gdrive-fod-band-actions' });
      const counts = el.createDiv({ cls: 'gdrive-fod-band-counts' });
      const bar = el.createDiv({ cls: 'gdrive-fod-band-bar' });
      const fill = bar.createDiv({ cls: 'gdrive-fod-band-fill' });
      parts = this.bandParts = { root: el, icon, text, actions, counts, bar, fill };
      el.onclick = () => src.openActivity();
    }
    el.className = `gdrive-fod-band is-${line.tone} is-clickable${discoveryLines ? ' is-discovery' : ''}${recovery ? ' is-recovery' : ''}`;
    el.setAttr('aria-label', t('band.openActivity'));
    const iconName = line.tone === 'ok' ? 'check-circle-2' : line.tone === 'busy' ? 'refresh-cw' : line.tone === 'warn' ? (this.signedOut ? 'user-x' : running?.paused ? 'pause-circle' : awaiting && !running ? 'inbox' : 'cloud-off') : 'alert-triangle';
    if (iconName !== parts.iconName) {
      setIcon(parts.icon, iconName);
      parts.iconName = iconName;
    }
    parts.text.setText(discoveryLines?.[0] ?? line.text);

    // Progress can update on every item. Keep the existing buttons and their focus
    // until an action or its label actually changes.
    const actions = parts.actions;
    const buttons: Array<{ label: string; cls: string; action: () => void; icon?: string }> = [];
    if (line.action === 'reconnect') buttons.push({ label: t('band.reconnectButton'), cls: 'mod-cta', action: () => src.reconnect() });
    if (this.signedOut) buttons.push({ label: t('band.connect'), cls: 'mod-cta', action: () => src.reconnect(), icon: 'log-in' });
    if (line.action === 'retry') buttons.push({ label: t('band.retry'), cls: '', action: () => src.retry() });
    if (snap.conflicts > 0) buttons.push({ label: t('band.conflicts', { count: snap.conflicts }), cls: 'is-warning', action: () => src.openConflicts(), icon: 'git-merge' });
    buttons.push({ label: t('band.activity'), cls: 'is-quiet', action: () => src.openActivity(), icon: 'activity' });
    const actionsKey = JSON.stringify([line.action, this.signedOut, buttons.map(button => button.label)]);
    if (parts.actionsKey !== actionsKey) {
      parts.actionsKey = actionsKey;
      actions.empty();
      for (const { label, cls, action, icon } of buttons) {
        const button = actions.createEl('button', { cls: `gdrive-fod-chip ${cls}` });
        if (icon) setIcon(button.createSpan(), icon);
        button.createSpan({ text: label });
        button.onclick = (event) => { event.stopPropagation(); action(); };
      }
    }

    parts.counts.hidden = !discoveryLines;
    const countsText = discoveryLines?.slice(1).join('\n');
    if (parts.countsText !== countsText) {
      parts.countsText = countsText;
      parts.counts.empty();
      for (const count of discoveryLines?.slice(1) ?? []) parts.counts.createDiv({ text: count });
    }
    parts.bar.hidden = !snap.online || !running || running.total === 0;
    if (running && !parts.bar.hidden) {
      parts.fill.setCssProps({ '--dod-progress': `${Math.round((running.done / running.total) * 100)}%` });
    }
  }

  /** Tapping a file opens it; if it is only on the drive, it is downloaded first. */
  private async openFile(node: TreeNode): Promise<void> {
    if (!this.statusSource) return;
    const path = node.localOnly ? node.path : this.effectivePath(node);
    if (!node.localOnly && !this.state.isSynced(path)) await this.runSync(node, true);
    if (node.localOnly || this.state.isSynced(path)) await this.statusSource.openFile(path);
  }

  getViewType(): string {
    return VIEW_TYPE;
  }
  getDisplayText(): string {
    return t('panel.title');
  }
  getIcon(): string {
    return 'cloud';
  }

  async onOpen(): Promise<void> {
    // When the Internet comes back, refresh the panel data (the connection STATE
    // is shown ONLY in the status bar). registerDomEvent is cleaned up automatically.
    this.registerDomEvent(window, 'online', () => void this.revalidate());
    if (this.statusSource) {
      this.register(this.statusSource.store.subscribe(() => this.renderBand()));
      this.register(this.statusSource.activity.subscribe(() => this.renderBand()));
      this.registerInterval(window.setInterval(() => this.renderBand(), 30_000)); // "N min ago"
    }
    // The panel must NEVER silently stay blank: any open error
    // is made visible on screen (message + stack), not only in the console.
    try {
      await this.renderPanel();
    } catch (e) {
      this.renderFatalError(e);
    }
  }

  private async renderPanel(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    const header = root.createDiv({ cls: 'gdrive-fod-header' });
    // Title + tree created FIRST → always visible, even if the header decoration
    // (refresh / folder icon) were to fail. The panel can no longer be blank.
    this.panelTitleEl = header.createSpan({ cls: 'gdrive-fod-title is-clickable' });
    this.updateTitle();
    this.bandEl = root.createDiv({ cls: 'gdrive-fod-band' });
    this.renderBand();
    this.treeEl = root.createDiv({ cls: 'gdrive-fod-tree' });
    // Isolated decoration: header icons are a "plus", never a blocking point.
    try {
      const refreshIcon = header.createSpan({ cls: 'gdrive-fod-refresh-icon' });
      header.prepend(refreshIcon); // left of the title
      setIcon(refreshIcon, 'refresh-cw');
      refreshIcon.setAttr('aria-label', t('panel.refreshButton'));
      refreshIcon.setAttr('role', 'button');
      refreshIcon.onclick = () => void this.refresh();
      this.refreshIconEl = refreshIcon;
    } catch (e) {
      console.error('[gdrive-fod] header decoration failed (non-blocking)', e);
    }
    void this.loadAccountEmail();
    await this.render();          // instant display (cache if available)
    void this.revalidate();       // in the background: refreshes the root if online
  }

  /** Silent revalidation (no spinner) of the tree: refreshes the data when
   *  possible; on a network failure, the cache stays displayed (the model handles the
   *  offline fallback). The connection STATE is shown only in the status bar.
   *  Invalidates ALL the cache (not only the root): the render only descends into
   *  the expanded folders, so the real cost is one Drive call per open folder. */
  /** Signed out: the drive tree and the account email disappear, the panel shows how to connect. */
  async onDisconnected(): Promise<void> {
    this.accountEmail = undefined;
    this.updateTitle();
    if (this.treeEl) await this.render();
  }

  /** Signed in: the tree and the account email come back. */
  async onConnected(): Promise<void> {
    void this.loadAccountEmail();
    if (this.treeEl) await this.revalidate();
  }

  /** Changes arrived from Drive (rename, move, addition, deletion). */
  onRemoteChanges(): Promise<void> {
    return this.revalidate();
  }

  private async revalidate(): Promise<void> {
    if (!this.treeEl) return; // view not rendered yet (e.g. very early network event)
    this.model.invalidateAll();
    await this.render();
  }

  /** Header title: working folder name if set, otherwise the account email
   *  (as soon as it is known), otherwise the generic label. */
  private updateTitle(): void {
    if (!this.panelTitleEl) return;
    const wr = this.workingRoot.get();
    if (wr) this.panelTitleEl.setText('📁 ' + wr.name);
    else this.panelTitleEl.setText(this.accountEmail ?? t('panel.title'));
  }

  /** The working folder changed (from the settings): reloads the tree and the title.
   *  The selection itself lives in the plugin settings, not in this panel. */
  async onWorkingRootChanged(): Promise<void> {
    this.model.invalidate(this.workingRoot.rootId());
    this.updateTitle();
    await this.render();
  }

  /** Last line of defense: shows the open error directly in the panel
   *  (instead of a mute blank), so it is readable without opening the console. */
  private renderFatalError(e: unknown): void {
    console.error('[gdrive-fod] onOpen failed', e);
    try {
      const root = this.contentEl;
      root.empty();
      const box = root.createDiv({ cls: 'gdrive-fod-fatal' });
      box.createDiv({ text: '⚠ Drive on Demand — ' + t('panel.error', { error: '' }) });
      const pre = box.createEl('pre');
      pre.setText(e instanceof Error ? (e.stack ?? e.message) : String(e));
    } catch (inner) {
      console.error('[gdrive-fod] error render failed', inner, e);
    }
  }

  /** Shows the connected Google account email in place of "Google Drive" as soon as
   *  it is known — best-effort, never blocks the panel from opening (not yet
   *  connected, expired token, etc. → the generic title stays displayed). */
  private async loadAccountEmail(): Promise<void> {
    try {
      const { email } = await this.drive.aboutUser();
      if (email) {
        this.accountEmail = email;
        this.updateTitle(); // does not overwrite a working folder name (see updateTitle)
      }
    } catch {
      // not connected / network error: keep the generic title, non-blocking
    }
  }

  /** Builds the tree off the DOM then replaces the content in one go: emptying
   *  `treeEl` before an asynchronous render brought the scroll back to the top on every synced
   *  file. Only the most recent render is applied (a folder sync
   *  launches one per file, without awaiting them). */
  /** Children to display right away: the cache if it exists (even stale, re-read afterwards in
   *  the background), otherwise a Drive read. Waiting for Drive before each render made
   *  expanding slow: all open folders were re-read one by one on every click. */
  private async childrenFor(folderId: string, path: string): Promise<TreeNode[]> {
    const cached = this.model.cachedChildren(folderId, path);
    if (!cached) return this.model.loadChildren(folderId, path);
    if (!this.model.isFresh(folderId)) this.staleShown.set(folderId, path);
    return cached;
  }

  /** Re-reads from Drive, in parallel, the folders displayed from a stale cache, then
   *  redraws once. */
  private async refreshStale(): Promise<void> {
    const stale = [...this.staleShown];
    this.staleShown.clear();
    if (stale.length === 0) return;
    await Promise.all(stale.map(([id, path]) => this.model.loadChildren(id, path).catch(() => undefined)));
    // Offline, nothing was re-read: do not redraw, otherwise we would loop forever.
    if (stale.some(([id]) => this.model.isFresh(id))) await this.render();
  }

  /** `awaitFresh`: also wait for the Drive re-read of the displayed folders (refresh
   *  button, whose icon spins until the end). */
  private async render(awaitFresh = false): Promise<void> {
    const generation = ++this.renderGeneration;
    this.orphanCandidates.clear();
    const out = createDiv();
    let signedOut = false;
    try {
      const rootId = this.workingRoot.rootId();
      if (!this.workingRoot.isCustom()) {
        out.createDiv({ text: t('panel.chooseFolderFirst') });
      }
      const rootNodes = this.workingRoot.isCustom() ? await this.childrenFor(rootId, '') : [];
      for (const n of rootNodes) await this.renderNode(out, n, 0, rootId);
    } catch (e) {
      out.empty();
      if (String(e).includes('NEED_INTERACTIVE_AUTH')) {
        signedOut = true;
        const box = out.createDiv({ cls: 'gdrive-fod-signed-out' });
        box.createDiv({ text: t('panel.notConnected') });
        const src = this.statusSource;
        if (src) {
          const btn = box.createEl('button', { text: t('band.connect'), cls: 'mod-cta' });
          btn.onclick = () => src.reconnect();
        }
      } else {
        out.createDiv({ text: t('panel.error', { error: errorText(e) }) });
      }
    }
    if (generation !== this.renderGeneration) return;
    if (signedOut !== this.signedOut) {
      this.signedOut = signedOut;
      this.renderBand();
    }
    this.treeEl.replaceChildren(...Array.from(out.childNodes));
    this.details?.refresh();
    void this.checkOrphans();
    if (awaitFresh) await this.refreshStale();
    else void this.refreshStale();
  }

  private async refresh(): Promise<void> {
    // refreshIconEl may be absent if the header decoration failed (see renderPanel).
    this.refreshIconEl?.addClass('is-spinning');
    this.orphansChecked.clear();
    try {
      this.model.invalidateAll();
      await this.render(true);
    } finally {
      this.refreshIconEl?.removeClass('is-spinning');
    }
  }

  /** Local path actually tracked by the state/index for this node — native Google
   *  files (Docs/Sheets/Slides) are materialized under `<path>.md` (see SyncEngine). */
  private effectivePath(node: TreeNode): string {
    return !node.isFolder && node.meta && isGoogleNative(node.meta.mimeType)
      ? SyncEngine.googleNativeLocalPath(node.path)
      : node.path;
  }

  /** The syncing node (itself or an ancestor whose sync is in progress) that `path` depends on,
   *  or undefined if nothing is in progress. A folder being synced/unsynced puts its whole
   *  displayed subtree on spinner (loaded or not yet loaded at the time of the click), until
   *  the whole operation — file or folder — finishes. */
  private syncingAncestor(path: string): string | undefined {
    if (this.doneWithinSync.has(path)) return undefined; // already processed individually
    if (this.syncing.has(path)) return path;
    for (const s of this.syncing) {
      if (path.startsWith(s + '/')) return s;
    }
    return undefined;
  }

  /** Aligns the folder state with its real content, based on the cache alone (no network
   *  call): forgets what no longer exists on Drive nor locally, then marks a folder "full"
   *  when all its content is synchronized. Only a folder sync used to mark it
   *  full: checked child by child, or emptied elsewhere, it stayed "partial". */
  private async reconcile(folder: TreeNode): Promise<void> {
    if (this.syncingAncestor(folder.path)) return;
    const children = this.model.cachedChildren(folder.id, folder.path);
    if (children && this.model.isFresh(folder.id)) {
      const names = new Set<string>();
      for (const c of children) {
        names.add(toNfc(c.name));
        names.add(toNfc(this.effectivePath(c).split('/').pop() ?? c.name));
      }
      await this.state.pruneMissingChildren(folder.path, names);
    }
    if (this.state.folderState(folder.path) === 'partial' && this.allChildrenSynced(folder)) {
      await this.state.setFolderFull(folder.path, [], [], true);
    }
  }

  /** Is all the Drive content of the folder synchronized, based on the cache alone? */
  private allChildrenSynced(folder: TreeNode): boolean {
    const children = this.model.cachedChildren(folder.id, folder.path)?.filter((c) => !c.localOnly);
    if (!children || children.length === 0) return false;
    return children.every((c) =>
      c.isFolder
        ? this.state.folderState(c.path) === 'checked' || this.allChildrenSynced(c)
        : this.state.isSynced(this.effectivePath(c)),
    );
  }

  private async checkOrphans(): Promise<void> {
    const paths = [...this.orphanCandidates].filter((p) => !this.orphansChecked.has(p));
    if (!this.orphans || paths.length === 0) return;
    for (const p of paths) this.orphansChecked.add(p);
    try {
      await this.orphans.reconcile(paths); // notifies the panel if something changed
    } catch (e) {
      console.error('[gdrive-fod] check of items gone from the drive', e);
    }
  }

  private async upload(node: TreeNode): Promise<void> {
    const parentDriveId = this.localParents.get(node.path);
    if (!parentDriveId || this.syncing.has(node.path)) return;
    this.syncing.add(node.path);
    await this.render();
    try {
      await this.create.uploadLocal(node.path, node.isFolder, parentDriveId);
      this.model.invalidate(parentDriveId); // the item is now on the drive
    } catch (err) {
      new Notice(t('panel.errorSync', { error: String(err) }));
    } finally {
      this.syncing.delete(node.path);
      await this.render();
    }
  }

  private status(node: TreeNode): SyncStatus {
    const failed = this.failures.get(node.path) ?? [];
    if (this.syncingAncestor(node.path)) return { kind: 'syncing', progress: this.syncProgress.get(node.path), failed };
    if (node.localOnly) return { kind: 'local', failed };
    const st = node.isFolder ? this.state.folderState(node.path) : this.state.fileState(this.effectivePath(node));
    return { kind: st === 'checked' ? 'offline' : st === 'partial' ? 'partial' : 'online', failed };
  }

  /** Makes `node` available offline (`on`) or frees its local copy (never on Drive). */
  private async runSync(node: TreeNode, on: boolean): Promise<void> {
    if (this.syncing.has(node.path)) return;
    const token = new CancelToken();
    this.cancelTokens.set(node.path, token);
    this.syncing.add(node.path);
    this.failures.delete(node.path);
    await this.render();
    const thisRunDone: string[] = [];
    const job = node.isFolder
      ? this.statusSource?.activity.start(t(on ? 'activity.jobDownload' : 'activity.jobFreeUp', { name: node.name || t('picker.driveRoot') }), () => token.cancel())
      : undefined;
    try {
      if (!node.isFolder) {
        if (on) await this.engine.syncFile(node, token);
        else await this.engine.unsyncFile(this.effectivePath(node), token);
      } else if (on) {
        const plan = await this.engine.planFolderSync(node, token);
        const total = plan.filter((n) => !n.isFolder).length;
        this.syncProgress.set(node.path, { done: 0, total });
        job?.progress(0, total);
        const result = await this.engine.applyFolderSync(node, plan, token, (path) => {
          thisRunDone.push(path);
          this.doneWithinSync.add(path);
          const p = this.syncProgress.get(node.path);
          if (p) p.done++;
          if (p) job?.progress(p.done, p.total, path);
          void this.render();
        });
        for (const f of result.failed) job?.issue(f, t('activity.downloadFailed'));
        if (result.failed.length > 0) this.failures.set(node.path, result.failed);
        job?.finish(t('activity.downloadDone', { count: total - result.failed.length, total }));
      } else {
        await this.engine.unsyncFolder(node, token);
        job?.finish(t('activity.freeUpDone'));
      }
    } catch (err) {
      if (isCancelledError(err)) job?.cancelled();
      else {
        job?.fail(errorText(err));
        new Notice(t('panel.errorSync', { error: errorText(err) }));
      }
    } finally {
      this.cancelTokens.delete(node.path);
      this.syncing.delete(node.path);
      this.syncProgress.delete(node.path);
      for (const p of thisRunDone) this.doneWithinSync.delete(p);
      await this.render();
    }
  }

  private openDetails(node: TreeNode): void {
    if (this.details?.node.path === node.path) return;
    this.details?.close();
    const ctl: SyncDetailsController = {
      status: (n) => this.status(n),
      makeOffline: (n) => void this.runSync(n, true),
      freeUp: (n) => void this.runSync(n, false),
      canUpload: (n) => Boolean(this.localParents.get(n.path)),
      upload: (n) => void this.upload(n),
      cancel: (n) => {
        const active = this.syncingAncestor(n.path);
        if (active) this.cancelTokens.get(active)?.cancel();
      },
    };
    const modal = new SyncDetailsModal(this.app, node, ctl, () => {
      if (this.details === modal) this.details = undefined;
    });
    this.details = modal;
    modal.open();
  }

  /** Right click (desktop) or long press (mobile) on a row → details. The long press
   *  cancels the tap that follows, so the folder is not also expanded. */
  private bindDetails(row: HTMLElement, node: TreeNode): void {
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      this.openDetails(node);
    });
    let timer: number | undefined;
    let fired = false;
    let x = 0;
    let y = 0;
    const cancel = () => window.clearTimeout(timer);
    row.addEventListener('touchstart', (e) => {
      fired = false;
      x = e.touches[0].clientX;
      y = e.touches[0].clientY;
      timer = window.setTimeout(() => {
        fired = true;
        this.openDetails(node);
      }, 500);
    }, { passive: true });
    row.addEventListener('touchmove', (e) => {
      if (Math.hypot(e.touches[0].clientX - x, e.touches[0].clientY - y) > 10) cancel();
    }, { passive: true });
    row.addEventListener('touchend', (e) => {
      cancel();
      if (fired) e.preventDefault();
    });
    row.addEventListener('touchcancel', cancel);
  }

  /** `parentDriveId` = REAL Drive id of the parent folder (to upload a local-only child),
   *  or null if the parent is itself local-only (not yet on Drive). */
  private async renderNode(out: HTMLElement, node: TreeNode, depth: number, parentDriveId: string | null): Promise<void> {
    if (node.localOnly) return this.renderLocalOnlyNode(out, node, depth, parentDriveId);

    const row = out.createDiv({ cls: 'gdrive-fod-row' });
    row.style.paddingLeft = `${depth * 16}px`;

    if (node.isFolder) await this.reconcile(node);
    const status = this.status(node);
    if (status.kind === 'syncing') {
      row.createSpan({ cls: 'gdrive-fod-spinner' });
      // percentage on the row that carries the sync (not on the whole subtree)
      const prog = status.progress;
      if (prog && prog.total > 0) {
        row.createSpan({ cls: 'gdrive-fod-progress', text: `${Math.round((prog.done / prog.total) * 100)} %` });
      }
    } else {
      // Status indicator only: (un)sync from the details (long press, right click).
      row.appendChild(statusDot(status.kind));
    }

    const icon = row.createSpan({ cls: 'gdrive-fod-icon' });
    setIcon(icon, node.isFolder ? (this.model.isExpanded(node.path) ? 'chevron-down' : 'chevron-right') : 'file');
    row.createSpan({ cls: 'gdrive-fod-name', text: ' ' + node.name });

    // Status icon, only when action is needed: failure, or cancelling a sync in progress.
    const badgeIcon = status.failed.length > 0 ? 'alert-circle' : status.kind === 'syncing' && this.syncing.has(node.path) ? 'x' : null;
    if (badgeIcon) {
      const badge = row.createSpan({ cls: `gdrive-fod-badge${status.failed.length > 0 ? ' is-error' : ''}` });
      setIcon(badge, badgeIcon);
      badge.setAttr('role', 'button');
      const cancels = badgeIcon === 'x';
      badge.setAttr('aria-label', cancels ? t('details.cancel') : t('details.open'));
      badge.onclick = (e) => {
        e.stopPropagation();
        if (cancels) {
          const active = this.syncingAncestor(node.path);
          if (active) this.cancelTokens.get(active)?.cancel();
        } else {
          this.openDetails(node);
        }
      };
    }
    this.bindDetails(row, node);
    if (!node.isFolder) row.onclick = () => void this.openFile(node);

    if (node.isFolder) {
      row.onclick = () => {
        this.model.toggle(node.path);
        setIcon(icon, this.model.isExpanded(node.path) ? 'chevron-down' : 'chevron-right');
        void this.render();
      };
      if (this.model.isExpanded(node.path)) {
        const children = await this.childrenFor(node.id, node.path);
        for (const c of children) await this.renderNode(out, c, depth + 1, node.id); // real Drive parent
      }
    }
  }

  /** "Local-only" node: exists locally, not on the drive → greyed out; upload is done from
   *  the details, only if the parent is a real drive folder (parentDriveId not null). */
  private async renderLocalOnlyNode(out: HTMLElement, node: TreeNode, depth: number, parentDriveId: string | null): Promise<void> {
    const row = out.createDiv({ cls: 'gdrive-fod-row gdrive-fod-local' });
    row.style.paddingLeft = `${depth * 16}px`;

    this.localParents.set(node.path, parentDriveId);
    if (this.syncingAncestor(node.path)) row.createSpan({ cls: 'gdrive-fod-spinner' });
    else row.appendChild(statusDot('local'));
    // Tracked but missing from the freshly re-read drive: deleted or moved elsewhere.
    if (parentDriveId && this.orphans?.isTracked(node.path) && this.model.isFresh(parentDriveId)) {
      this.orphanCandidates.add(node.path);
    }

    const icon = row.createSpan({ cls: 'gdrive-fod-icon' });
    setIcon(icon, node.isFolder ? (this.model.isExpanded(node.path) ? 'chevron-down' : 'chevron-right') : 'file');
    row.createSpan({ cls: 'gdrive-fod-name', text: ' ' + node.name });
    // One-tap upload, without going through the details (only if the parent is on the drive).
    if (parentDriveId && !this.syncingAncestor(node.path)) {
      const up = row.createSpan({ cls: 'gdrive-fod-badge gdrive-fod-upload-btn' });
      setIcon(up, 'upload');
      up.setAttr('role', 'button');
      up.setAttr('aria-label', t('panel.uploadButton'));
      up.onclick = (e) => {
        e.stopPropagation();
        void this.upload(node);
      };
    }
    this.bindDetails(row, node);
    if (!node.isFolder) row.onclick = () => void this.openFile(node);

    if (node.isFolder) {
      row.onclick = () => {
        this.model.toggle(node.path);
        setIcon(icon, this.model.isExpanded(node.path) ? 'chevron-down' : 'chevron-right');
        void this.render();
      };
      if (this.model.isExpanded(node.path)) {
        const children = await this.model.loadChildren(node.id, node.path); // `local:` id → local children
        for (const c of children) await this.renderNode(out, c, depth + 1, null); // no real Drive parent
      }
    }
  }

  async onClose(): Promise<void> {
    this.contentEl.empty();
  }
}
