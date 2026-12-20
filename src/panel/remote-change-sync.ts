import type { MirrorIndex } from '../mirror/mirror-index';
import type { SelectiveSyncState } from './selective-sync-state';
import { reindexPaths, untrackPaths } from '../mirror/reindex';
import type { MirrorEntry } from '../mirror/mirror-index';
import { MASS_DELETE_THRESHOLD, topLevel } from './delete-relay';
import { isIgnored } from '../mirror/tree-mirror';
import { toNfc } from '../util/nfc';
import { isNetworkError } from '../util/network-error';
import { errorText } from '../util/error-text';
import { DriveChangesError, isFolder, isGoogleNative, localName, type DriveNode, type DriveReadProgress, type ReportDriveRead } from '../drive/drive-client';
import { CancelledError, isCancelledError } from '../util/cancel-token';
import type { DiscoveryFolder, DiscoveryOptions } from './folder-root-sync';
import type { PersistAdapter } from '../auth/token-store';
import { md5 } from '../util/md5';
import { hashContent } from '../util/content-hash';
import { isText } from '../mirror/hydrator';
import { isConflictCopy } from './conflicts';
import type { PathLocks } from '../util/path-locks';
import { LocalSyncError } from '../util/local-sync-error';
import { invalidateRecoveryDirectories, readRecoveryCheckpoint, type RecoveryCheckpoint, type RecoveryChange } from './recovery-checkpoint';

type Change = RecoveryChange;

type RecoveryReason = 'rejected' | 'missing' | 'rootChanged' | 'unbound' | 'resumed';
type MetadataStage = 'retryChanges' | 'reconcileTracked' | 'verifyTracked';
type MetadataCounts = { available: number; unavailable: number; deferred: number };
type ItemProgress = { done: number; total: number; current?: string };

export type RemoteScanProgress =
  | { stage: 'request'; request: DriveReadProgress }
  | { stage: 'changesPage'; page: number }
  | { stage: 'newCursor'; reason: RecoveryReason }
  | { stage: 'planChanges'; count: number }
  | ({ stage: MetadataStage } & ItemProgress & MetadataCounts)
  | ({ stage: 'applyChanges' | 'verifyRemovals' } & ItemProgress)
  | { stage: 'probeCursor' | 'verifyRoot' | 'saveCursor' };

type ReportProgress = NonNullable<RemoteScanContext['onProgress']>;

function reportRead(onProgress?: ReportProgress): ReportDriveRead | undefined {
  return onProgress && (request => onProgress({ stage: 'request', request }));
}

export interface RemoteScanContext {
  onProgress?: (progress: RemoteScanProgress) => void;
  valid: () => boolean;
  /** A startup, root transition, or scheduled inventory is already due. */
  inventoryDue?: boolean;
  discover: (targets: readonly DiscoveryFolder[] | undefined, recovery: boolean,
    hooks?: Pick<DiscoveryOptions, 'reconcileProjections' | 'verifyInventory' | 'resume'>) => Promise<void>;
}

interface RemoteDrive {
  withRequestProgress?(report: ReportDriveRead): RemoteDrive;
  getStartPageToken(report?: ReportDriveRead): Promise<string>;
  isPresentInSyncRoot?(id: string): Promise<boolean>;
  verifySyncTarget?(id: string, expected: { folder: boolean; path: string; parentId?: string; name?: string }): Promise<void>;
  getRootFolderId(): Promise<string>;
  fileStatus(fileId: string, report?: ReportDriveRead): Promise<{ gone: true } | { gone: false; parents: string[]; name?: string; mimeType?: string }>;
  listChanges(pageToken: string, report?: ReportDriveRead): Promise<{
    changes: Change[];
    newStartPageToken?: string;
    nextPageToken?: string;
  }>;
  /** Files (not folders, not trashed) whose name is one of `names`, wherever they are. */
  findByNames?(names: string[]): Promise<RemoteFile[]>;
}

function sameMimeType(first: string, second: string): boolean {
  return first === second || (['text/plain', 'text/markdown'].includes(first) && ['text/plain', 'text/markdown'].includes(second));
}

function assertDriveName(name: string): void {
  if (!name || /[/\\]/.test(name) || name === '.' || name === '..') throw new LocalSyncError(`Unsafe Drive name: ${name}`);
}

const MASS_REMOVAL_DEFERRED = 'Many tracked items disappeared from Drive. Run Repair to review the local removals.';

export interface RemoteFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  md5Checksum?: string;
  headRevisionId?: string;
  modifiedTime?: string;
  size?: string;
}
interface RemotePull {
  refreshFile(path: string, report?: ReportDriveRead): Promise<unknown>;
}
interface RemoteVault {
  rename(oldPath: string, newPath: string): Promise<void>;
  /** To the vault's `.trash`, never a permanent deletion. */
  trashToVault(path: string, assertSafe?: () => void): Promise<void>;
  isEmptyFolder?(path: string): boolean;
  trashEmptyFolderToVault?(path: string, assertSafe: () => void): Promise<boolean>;
  remove?(path: string): Promise<void>;
  readBinary?(path: string): Promise<ArrayBuffer>;
  readText?(path: string): Promise<string>;
  exists?(path: string): Promise<boolean>;
}

export interface RepairResult {
  renamed: number;
  removed: number;
  /** Local files no longer tracked that are on the drive, identical, elsewhere: put back in place. */
  relinked: number;
  /** More than MASS_DELETE_THRESHOLD such files: left for the user to approve (see relink). */
  relinkPending: number;
  /** More than MASS_DELETE_THRESHOLD items gone from the drive: left for the user to approve
   *  (see trashPending), never a dialog in the middle of a check. */
  removalPending: number;
  failed: number;
}

export interface RepairOptions {
  onProgress?: (done: number, total: number, current?: string) => void;
  /** An item could not be handled: shown to the user with the reason. */
  onIssue?: (path: string, reason: string) => void;
  /** Drive ids already checked by an interrupted pass: not checked again. */
  skip?: ReadonlySet<string>;
  /** An item is settled (in place, moved back): a resumed pass can skip it. */
  onChecked?: (driveId: string) => void;
}

export interface RemoteChangeSyncOptions {
  /** Pause admission of new local reconciliation jobs during working-folder transitions. */
  canRun?: () => boolean;
  /** Shared with push/pull: transfers must not overlap removal or untracking. */
  locks?: PathLocks;
  /** Changes on this device invalidate asynchronous removal validation. */
  localChangeVersion?: () => number;
  drive: RemoteDrive;
  index: MirrorIndex;
  state: SelectiveSyncState;
  vault: RemoteVault;
  pull: RemotePull;
  /** Drive id of the working root ("root" or the id of a working folder). */
  rootId: () => string;
  adapter: PersistAdapter; // persists the changes cursor and inventory checkpoint
  now?: () => number;
  onRename?: (oldPath: string, newPath: string) => void;
  /** Relevant Drive changes, including content-only edits, invalidate the
   *  panel's persistent tree cache. */
  onRemoteChanges?: () => void;
  /** True if `path` (or its content) has local changes not yet pushed. */
  hasPendingPush?: (path: string) => boolean;
  /** More than MASS_DELETE_THRESHOLD items deleted on Drive: true if the user
   *  confirms. Absent: nothing is deleted locally. */
  confirmMassDelete?: (count: number) => Promise<boolean>;
  /** Every file of the vault (NFC paths, sizes in bytes), to find the ones no longer tracked. */
  localFiles?: () => { path: string; size: number }[];
  /** Called right before the plugin moves a local item to `newPath` to mirror the drive:
   *  the vault rename event that follows must not be sent back to the drive. */
  beforeLocalMove?: (newPath: string) => void;
}

/** Periodic full sweep: asks Drive "what changed?" (Changes API)
 *  and applies it LOCALLY, for files/folders already synced:
 *   - renamed / moved on Drive → renamed / moved locally (+ reindexing), into
 *     folders not synced yet too; moved out of the working root → like a deletion;
 *   - content modified → pulled;
 *   - deleted, trashed or no longer accessible → vault `.trash`, unless
 *     local changes were not pushed yet (deletion is deferred as a conflict).
 *  Only downloads new Drive files under a fully synced folder.
 *  Complements the 5 s refresh of open notes. */
export class RemoteChangeSync {
  private token: string | null = null;
  private tokenRoot?: string;
  private inventoryVerifiedAt?: number;
  private recovery?: RecoveryCheckpoint;
  private operations: Promise<void> = Promise.resolve();
  private rootMappingId?: { root: string; id: string };
  private pendingChanges = new Map<string, string>();
  private durablePending = '[]';
  private pendingRoot?: string;
  /** Drive folders met while walking up parents, for one pass (scan, reconcile, repair). */
  private folders = new Map<string, { name?: string; parents: string[] } | null>();
  private pendingRemovals: string[] = [];

  constructor(private opts: RemoteChangeSyncOptions) {}

  whenIdle(): Promise<void> { return this.operations; }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.operations.then(() => {
      if (this.opts.canRun && !this.opts.canRun()) throw new LocalSyncError('Working folder is changing; retry synchronization afterward.');
      return operation();
    });
    this.operations = run.then(() => undefined, () => undefined);
    return run;
  }

  scan(context: RemoteScanContext): Promise<void> { return this.run(() => this.scanNow(context)); }
  reconcileOrphans(paths: string[]): Promise<void> { return this.run(() => this.reconcileOrphansNow(paths)); }
  repair(options: RepairOptions = {}): Promise<RepairResult> { return this.run(() => this.repairNow(options)); }
  trashPending(): Promise<number> { return this.run(() => this.trashPendingNow()); }
  relink(options: RepairOptions = {}): Promise<{ relinked: number; failed: number }> { return this.run(() => this.relinkNow(options)); }

  async load(): Promise<void> {
    const d = await this.opts.adapter.load();
    this.recovery = readRecoveryCheckpoint(d.recovery);
    this.token = typeof d.changesToken === 'string' ? d.changesToken : null;
    this.tokenRoot = typeof d.changesRootId === 'string' ? d.changesRootId : undefined;
    const verifiedAt = d.inventoryVerifiedAt;
    this.inventoryVerifiedAt = typeof verifiedAt === 'number' && Number.isFinite(verifiedAt) && verifiedAt >= 0
      ? verifiedAt : undefined;
    this.pendingRoot = typeof d.pendingChangesRootId === 'string' ? d.pendingChangesRootId : this.tokenRoot;
    this.pendingChanges.clear();
    if (Array.isArray(d.pendingChanges)) {
      for (const pending of d.pendingChanges as unknown[]) {
        if (!pending || typeof pending !== 'object') continue;
        const { fileId, reason } = pending as Record<string, unknown>;
        if (typeof fileId === 'string' && typeof reason === 'string') this.pendingChanges.set(fileId, reason);
      }
    }
    this.durablePending = JSON.stringify([...this.pendingChanges]);
  }

  verifiedInventoryAt(): number | undefined {
    return this.token && this.tokenRoot === this.opts.rootId() ? this.inventoryVerifiedAt : undefined;
  }

  /** Called after draining sync and before clearing the old folder's local index. */
  async invalidateInventory(): Promise<void> {
    const data = { ...await this.opts.adapter.load() };
    delete data.inventoryVerifiedAt;
    delete data.recovery;
    await this.opts.adapter.save(data);
    this.inventoryVerifiedAt = undefined;
    this.recovery = undefined;
  }

  private async saveToken(token: string, root: string, assertCurrent: () => void, verifiedAt: number | undefined): Promise<void> {
    const data = await this.opts.adapter.load();
    assertCurrent();
    // Bind the verification timestamp and deferred work to the same root as the cursor.
    const pendingChanges = [...this.pendingChanges].map(([fileId, reason]) => ({ fileId, reason }));
    await this.opts.adapter.save({
      ...data, changesToken: token, changesRootId: root, inventoryVerifiedAt: verifiedAt, pendingChanges, pendingChangesRootId: root,
    });
    this.token = token;
    this.tokenRoot = root;
    this.inventoryVerifiedAt = verifiedAt;
    this.pendingRoot = root;
    this.durablePending = JSON.stringify([...this.pendingChanges]);
  }

  /** Remains visible between full scans until every deferred item is resolved. */
  pendingIssue(): string | undefined {
    if (this.pendingChanges.size === 0) return undefined;
    const reason = this.pendingChanges.values().next().value ?? 'Local sync operation failed';
    return `${this.pendingChanges.size} sync item(s) need attention: ${reason}`;
  }

  private async savePendingChanges(): Promise<void> {
    const pendingChanges = [...this.pendingChanges].map(([fileId, reason]) => ({ fileId, reason }));
    const signature = JSON.stringify([...this.pendingChanges]);
    if (this.durablePending === signature) return;
    const data = await this.opts.adapter.load();
    await this.opts.adapter.save({ ...data, pendingChanges, pendingChangesRootId: this.opts.rootId() });
    this.pendingRoot = this.opts.rootId();
    this.durablePending = signature;
  }

  private async readTrackedMetadata(ids: readonly string[], assertCurrent: () => void, onProgress: ReportProgress | undefined,
    stage: MetadataStage, retryPending = false): Promise<Change[]> {
    const paths = onProgress && ids.length ? this.byId() : undefined;
    const progress = onProgress && ((done: number, counts: MetadataCounts, fileId?: string) =>
      onProgress({ stage, done, total: ids.length, current: fileId ? paths?.get(fileId) : undefined, ...counts }));
    return this.liveChanges(ids, assertCurrent, retryPending, progress, reportRead(onProgress));
  }

  /** On restart, deferred file IDs are still reconciled with live metadata. */
  private async liveChanges(ids: readonly string[], assertCurrent: () => void, retryPending = false,
    report?: (done: number, counts: MetadataCounts, fileId?: string) => void, onRead?: ReportDriveRead): Promise<Change[]> {
    const changes: Change[] = [];
    const counts = { available: 0, unavailable: 0, deferred: 0 };
    for (const [done, fileId] of ids.entries()) {
      assertCurrent();
      report?.(done, counts, fileId);
      try {
        const status = await this.opts.drive.fileStatus(fileId, onRead);
        if (!status.gone && (!status.name || status.parents.length === 0)) {
          throw new LocalSyncError(`Drive omitted the current name or parents for ${fileId}`);
        }
        changes.push(status.gone ? { fileId, removed: true } : {
          fileId, removed: false, name: status.name, parents: status.parents,
          mimeType: status.mimeType,
        });
        if (status.gone) counts.unavailable++;
        else counts.available++;
      } catch (error) {
        if (!retryPending || isNetworkError(error) || isCancelledError(error)) throw error;
        this.pendingChanges.set(fileId, errorText(error));
        counts.deferred++;
      }
    }
    assertCurrent();
    if (ids.length) report?.(ids.length, counts);
    return changes;
  }

  /** Cache the real id for the current working root, invalidating it on a root change. */
  private requestDrive(onRead?: ReportDriveRead): RemoteDrive {
    const drive = this.opts.drive;
    return onRead ? drive.withRequestProgress?.(onRead) ?? drive : drive;
  }

  private async rootMapping(onRead?: ReportDriveRead): Promise<string> {
    const root = this.opts.rootId();
    if (this.rootMappingId?.root !== root) {
      const id = root === 'root' ? await this.requestDrive(onRead).getRootFolderId() : root;
      this.rootMappingId = { root, id };
    }
    return this.rootMappingId.id;
  }

  private async discoveryPlan(changes: Change[], root: string, tracked: ReadonlyMap<string, string>, onRead?: ReportDriveRead) {
    const targets = new Map<string, DiscoveryFolder & { descend: Set<string> }>();
    let full = false;
    let structural = false;
    for (const change of changes) {
      const path = tracked.get(change.fileId);
      if (change.fileId === root) {
        full ||= change.removed || Boolean(change.mimeType && !isFolder(change.mimeType));
        continue; // Renaming the selected root does not change relative paths.
      }
      if (change.removed) {
        structural ||= path !== undefined;
        // Unknown tombstones are considered separately for unanchored paths.
        continue;
      }
      const entry = path === undefined ? undefined : this.opts.index.get(path);
      const parentPath = path?.slice(0, Math.max(0, path.lastIndexOf('/')));
      const parentId = parentPath ? this.opts.index.get(parentPath)?.driveId : root;
      if (entry && !entry.isFolder && entry.hydrated && this.opts.state.isSynced(path!)
        && change.mimeType && sameMimeType(change.mimeType, entry.mimeType) && change.name
        && localName(toNfc(change.name), change.mimeType) === path!.split('/').at(-1)
        && change.parents?.length === 1 && change.parents[0] === parentId) continue;

      let parents = change.parents;
      if (parents?.length !== 1 && !entry) {
        const status = await this.opts.drive.fileStatus(change.fileId, onRead);
        if (status.gone || status.parents.length === 0) continue;
        parents = status.parents;
      }
      if (parents?.length !== 1) { full = true; continue; }
      let id: string | undefined = parents[0];
      // The complete sibling listing determines whether this ID is a folder.
      // A move-in can be reported without MIME or separate descendant events.
      let descend = change.fileId;
      const visited = new Set<string>();
      while (id) {
        const anchor = id === root ? '' : tracked.get(id);
        if (anchor !== undefined && (id === root || this.opts.index.get(anchor)?.isFolder)) {
          const target = targets.get(id) ?? { id, path: anchor, descend: new Set<string>() };
          target.descend.add(descend);
          targets.set(id, target);
          structural = true;
          break;
        }
        if (!/^[\w-]+$/.test(id) || visited.has(id) || visited.size >= 64) { full = true; break; }
        visited.add(id);
        const folder = await this.folderStatus(id, onRead);
        if (!folder || folder.parents.length > 1) { full = true; break; }
        descend = id;
        id = folder.parents[0];
      }
      structural ||= path !== undefined;
    }
    return { full, structural, targets: [...targets.values()] };
  }

  private async folderStatus(id: string, onRead?: ReportDriveRead) {
    let folder = this.folders.get(id);
    if (folder === undefined) {
      const status = await this.opts.drive.fileStatus(id, onRead);
      folder = status.gone ? null : { name: status.name, parents: status.parents };
      this.folders.set(id, folder);
    }
    return folder;
  }

  private async scanNow(context: RemoteScanContext): Promise<void> {
    const root = this.opts.rootId();
    const assertCurrent = () => {
      if (!context.valid() || this.opts.rootId() !== root) throw new CancelledError();
    };
    assertCurrent();
    const mapping = await this.rootMapping(reportRead(context.onProgress));
    assertCurrent();
    if (this.recovery?.root === root && this.recovery.mapping === mapping) {
      try { await this.recoverCursor(context, root, mapping, assertCurrent, 'resumed'); return; }
      catch (error) {
        if (!(error instanceof DriveChangesError) || !error.invalidCursor) throw error;
        await this.saveRecovery(undefined, assertCurrent);
        await this.recoverCursor(context, root, mapping, assertCurrent, 'rejected');
        return;
      }
    }
    if (this.pendingRoot !== undefined && this.pendingRoot !== root) {
      this.pendingChanges.clear();
      this.durablePending = '[]';
    }
    // Older versions advanced account-wide cursors before inventory. Repair
    // that potential gap once when upgrading an unbound, populated ledger.
    const legacy = this.tokenRoot === undefined && context.inventoryDue && this.opts.index.paths().length > 0;
    if (!this.token || legacy || (this.tokenRoot !== undefined && this.tokenRoot !== root)) {
      const reason: RecoveryReason = !this.token ? 'missing' : legacy ? 'unbound' : 'rootChanged';
      await this.recoverCursor(context, root, mapping, assertCurrent, reason);
      return;
    }

    let feed: Awaited<ReturnType<RemoteChangeSync['readFeed']>>;
    try { feed = await this.readFeed(this.token, assertCurrent, context.onProgress); }
    catch (error) {
      if (!(error instanceof DriveChangesError) || !error.invalidCursor) throw error;
      await this.recoverCursor(context, root, mapping, assertCurrent, 'rejected');
      return;
    }
    await this.applyFeed(context, feed, root, mapping, assertCurrent);
  }

  private async readFeed(start: string, assertCurrent: () => void,
    onProgress?: RemoteScanContext['onProgress']): Promise<{ changes: Change[]; next: string }> {
    let page: string | undefined = start;
    let next = start;
    const visited = new Set<string>();
    const latest = new Map<string, Change>();
    const onRead = reportRead(onProgress);
    while (page) {
      assertCurrent();
      if (visited.has(page)) throw new LocalSyncError('Drive changes pagination repeated a token');
      visited.add(page);
      onProgress?.({ stage: 'changesPage', page: visited.size });
      const response = await this.opts.drive.listChanges(page, onRead);
      assertCurrent();
      for (const change of response.changes) latest.set(change.fileId, change);
      const token = response.nextPageToken ?? response.newStartPageToken;
      if (typeof token !== 'string' || !token) throw new LocalSyncError('Drive changes response omitted its next token');
      next = token;
      page = response.nextPageToken;
    }
    return { changes: [...latest.values()], next };
  }

  private async saveRecovery(checkpoint: RecoveryCheckpoint | undefined, assertCurrent: () => void): Promise<void> {
    const data = { ...await this.opts.adapter.load() };
    assertCurrent();
    if (checkpoint) data.recovery = structuredClone(checkpoint);
    else delete data.recovery;
    await this.opts.adapter.save(data);
    assertCurrent();
    this.recovery = checkpoint;
  }

  private async recoverCursor(context: RemoteScanContext, root: string, mapping: string, assertCurrent: () => void, reason: RecoveryReason): Promise<void> {
    const onRead = reportRead(context.onProgress);
    context.onProgress?.({ stage: 'newCursor', reason });
    let checkpoint = this.recovery?.root === root && this.recovery.mapping === mapping ? this.recovery : undefined;
    const resuming = Boolean(checkpoint);
    if (!checkpoint) {
      const reference = await this.opts.drive.getStartPageToken(onRead);
      assertCurrent();
      context.onProgress?.({ stage: 'probeCursor' });
      const probe = await this.opts.drive.listChanges(reference, onRead);
      assertCurrent();
      if (!probe.nextPageToken && !probe.newStartPageToken) throw new LocalSyncError('Drive changes response omitted its next token');
      checkpoint = { version: 1, root, mapping, reference, cursor: reference,
        metadataIds: [...new Set([...this.byId().keys(), ...this.pendingChanges.keys()])],
        metadata: [], applied: [], reconciled: false, directories: [], queued: [] };
      await this.saveRecovery(checkpoint, assertCurrent);
    }
    context.onProgress?.({ stage: 'verifyRoot' });
    await this.requestDrive(onRead).verifySyncTarget?.(mapping, { folder: true, path: '' });
    assertCurrent();
    const save = async (patch: Partial<RecoveryCheckpoint>) => {
      const next = { ...checkpoint!, ...patch };
      await this.saveRecovery(next, assertCurrent);
      checkpoint = next;
    };

    // Acknowledge feed pages only together with their invalidations and queued
    // events. A crash cannot skip a new file, even in an already-finished folder.
    if (resuming) {
      const feed = await this.readFeed(checkpoint.cursor, assertCurrent, context.onProgress);
      const queued = [...new Map([...checkpoint.queued, ...feed.changes].map(change => [change.fileId, change])).values()];
      const changed = new Set(queued.map(change => change.fileId));
      await save({ cursor: feed.next, queued,
        directories: invalidateRecoveryDirectories(checkpoint, queued),
        metadata: checkpoint.reconciled ? checkpoint.metadata : checkpoint.metadata.filter(change => !changed.has(change.fileId)),
        applied: checkpoint.applied.filter(id => !changed.has(id)),
      });
    }

    if (!checkpoint.reconciled) {
      const metadata = [...checkpoint.metadata];
      const known = new Set(metadata.map(change => change.fileId));
      const paths = this.byId();
      let available = metadata.filter(change => !change.removed).length;
      let unavailable = metadata.length - available;
      const report = (id?: string) => context.onProgress?.({ stage: 'reconcileTracked', done: metadata.length,
        total: checkpoint!.metadataIds.length, current: id ? paths.get(id) : undefined, available, unavailable, deferred: 0 });
      try {
        for (const id of checkpoint.metadataIds) {
          if (known.has(id)) continue;
          report(id);
          const [change] = await this.liveChanges([id], assertCurrent, false, undefined, onRead);
          metadata.push(change);
          if (change.removed) unavailable++; else available++;
          if (metadata.length % 25 === 0) await save({ metadata: [...metadata] });
        }
      } finally {
        // Keep the last small batch on timeout too. Cancellation/root changes
        // fail assertCurrent and may replay that batch, never trust stale state.
        if (metadata.length !== checkpoint.metadata.length) await save({ metadata: [...metadata] });
      }
      if (metadata.length) report();
      this.folders.clear();
      // A durable retry record takes precedence over a completion receipt,
      // including records written by an interrupted earlier implementation.
      const applied = new Set(checkpoint.applied.filter(id => !this.pendingChanges.has(id)));
      if (applied.size !== checkpoint.applied.length) await save({ applied: [...applied] });
      try {
        await this.applyChanges(metadata.filter(change => !applied.has(change.fileId)), mapping, assertCurrent, true, context.onProgress,
          async id => {
            applied.add(id);
            if (applied.size % 25 === 0) await save({ applied: [...applied] });
          });
      } finally {
        if (applied.size !== checkpoint.applied.length) await save({ applied: [...applied] });
      }
      const issue = this.pendingIssue();
      if (issue) throw new LocalSyncError(issue);
      await save({ reconciled: true, metadataIds: [], metadata: [], applied: [] });
    }

    // Apply changes that arrived while the app was away before reusing receipts.
    // Failures on tracked items keep their existing durable retry records.
    this.folders.clear();
    const changes = await this.prepareFeedChanges(checkpoint.queued, mapping, assertCurrent, context.onProgress);
    const tracked = this.byId();
    this.folders.clear();
    const plan = await this.discoveryPlan(changes, mapping, tracked, onRead);
    const targets = new Set(plan.targets.filter(target => {
      const saved = checkpoint!.directories.find(directory => directory.id === target.id);
      // A known child folder is already in the saved traversal, including an
      // unfinished child. Only newly discovered branches need its parent relisted.
      return !saved || [...target.descend].some(id => !saved.children.some(child => child.id === id));
    }).map(target => target.id));
    // Partial events can acquire their parent only during live planning. Persist
    // those invalidations too, before acknowledging the queued events.
    const directories = plan.full ? [] : invalidateRecoveryDirectories(checkpoint, changes).filter(directory => !targets.has(directory.id));
    if (directories.length !== checkpoint.directories.length) await save({ directories });
    if (changes.length) await this.applyChanges(changes, mapping, assertCurrent, true, context.onProgress);
    await save({ queued: [] });

    await this.finishRecovery(context, root, mapping, assertCurrent, reason === 'rejected' || !context.inventoryDue);
  }

  private async finishRecovery(context: RemoteScanContext, root: string, mapping: string, assertCurrent: () => void, recovering: boolean, catchUp = true): Promise<void> {
    let checkpoint = this.recovery!;
    await context.discover(undefined, recovering, {
      reconcileProjections: ids => this.reconcileProjections(ids, mapping, assertCurrent, context.onProgress),
      verifyInventory: checkpoint.verifyInventory ? listed =>
        this.verifyTrackedInventory(new Set(checkpoint.metadataIds), listed, mapping, assertCurrent, context.onProgress) : undefined,
      resume: {
        directories: checkpoint.directories,
        save: async directory => {
          const next = { ...checkpoint, directories: [...checkpoint.directories.filter(saved => saved.id !== directory.id), directory] };
          await this.saveRecovery(next, assertCurrent);
          checkpoint = next;
        },
      },
    });
    this.opts.onRemoteChanges?.();
    context.onProgress?.({ stage: 'saveCursor' });
    if (catchUp) {
      // Recovery catches up before admitting the local sweep. A normal full
      // check retains its existing polling cadence from the captured position.
      await this.saveToken(checkpoint.cursor, root, assertCurrent, undefined);
      const feed = await this.readFeed(checkpoint.cursor, assertCurrent, context.onProgress);
      await this.applyFeed({ ...context, inventoryDue: false }, feed, root, mapping, assertCurrent, true);
    } else {
      await this.saveToken(checkpoint.cursor, root, assertCurrent, this.opts.now?.() ?? Date.now());
      const issue = this.pendingIssue();
      if (issue) throw new LocalSyncError(issue);
    }
    await this.saveRecovery(undefined, assertCurrent);
  }

  private async prepareFeedChanges(incoming: readonly Change[], mapping: string, assertCurrent: () => void,
    onProgress?: ReportProgress): Promise<Change[]> {
    const fromFeed = new Set(incoming.map(change => change.fileId));
    const retryIds = [...this.pendingChanges.keys()].filter(id => !fromFeed.has(id));
    const retry = await this.readTrackedMetadata(retryIds, assertCurrent, onProgress, 'retryChanges', true);
    const changes = [...incoming, ...retry];
    if (changes.length) onProgress?.({ stage: 'planChanges', count: changes.length });
    const tracked = changes.length ? this.byId() : new Map<string, string>();
    const onRead = reportRead(onProgress);
    for (const [i, change] of changes.entries()) {
      if (change.removed || !tracked.has(change.fileId) || change.name && change.parents?.length) continue;
      // Partial event metadata describes neither a safe move nor a deletion.
      // Use the live item to decide before applying or planning anything.
      const [current] = await this.liveChanges([change.fileId], assertCurrent, false, undefined, onRead);
      changes[i] = current;
    }
    const unknownRemoval = changes.some(change => change.removed && !tracked.has(change.fileId));
    if (unknownRemoval) {
      const handled = new Set(changes.map(change => change.fileId));
      const ids = [...tracked].filter(([id, path]) => !handled.has(id) && this.hasUnindexedParent(path)).map(([id]) => id);
      if (ids.length > 0) {
        const orphans = await this.readTrackedMetadata(ids, assertCurrent, onProgress, 'verifyTracked');
        await this.applyChanges(orphans, mapping, assertCurrent, true, onProgress);
        this.opts.onRemoteChanges?.();
      }
    }
    return changes;
  }

  private async applyFeed(context: RemoteScanContext, feed: { changes: Change[]; next: string }, root: string,
    mapping: string, assertCurrent: () => void, alreadyInventoried = false): Promise<void> {
    this.folders.clear();
    const changes = await this.prepareFeedChanges(feed.changes, mapping, assertCurrent, context.onProgress);
    const tracked = changes.length ? this.byId() : new Map<string, string>();
    const onRead = reportRead(context.onProgress);
    const plan = await this.discoveryPlan(changes, mapping, tracked, onRead);
    assertCurrent();
    if (changes.length > 0) await this.applyChanges(changes, mapping, assertCurrent, false, context.onProgress);
    else await this.savePendingChanges();
    // Recompute target paths after moves, so we never try to list a folder at
    // the path it had before its parent was moved in this same batch.
    const after = plan.targets.length ? this.byId() : new Map<string, string>();
    const targets = plan.targets.flatMap(target => {
      if (target.id === mapping) return [target];
      const path = after.get(target.id);
      return path === undefined ? [] : [{ ...target, path }];
    });
    if (plan.full && alreadyInventoried) throw new LocalSyncError('Drive changed during reconciliation; verification is pending');
    const reconcileProjections = (ids: readonly string[]) => this.reconcileProjections(ids, mapping, assertCurrent, context.onProgress);
    const needsInventory = plan.full || context.inventoryDue;
    if (needsInventory) {
      const beforeInventory = new Set(this.byId().keys());
      await this.saveRecovery({ version: 1, root, mapping, reference: feed.next, cursor: feed.next,
        metadataIds: [...beforeInventory], metadata: [], applied: [], reconciled: true, verifyInventory: true,
        directories: [], queued: [] }, assertCurrent);
      await this.finishRecovery(context, root, mapping, assertCurrent, false, false);
      return;
    } else if (targets.length > 0) await context.discover(targets, false, { reconcileProjections });

    // Deferred items are persisted with the cursor and retried independently.
    const verifiedInventory = needsInventory || alreadyInventoried;
    if (verifiedInventory || feed.next !== this.token || this.tokenRoot !== root) {
      context.onProgress?.({ stage: 'saveCursor' });
      const verifiedAt = verifiedInventory ? (this.opts.now?.() ?? Date.now()) : this.verifiedInventoryAt();
      await this.saveToken(feed.next, root, assertCurrent, verifiedAt);
    }
    if (plan.structural || needsInventory) this.opts.onRemoteChanges?.();
    const issue = this.pendingIssue();
    if (issue) throw new LocalSyncError(issue);
  }

  private async reconcileProjections(ids: readonly string[], mapping: string, assertCurrent: () => void,
    onProgress?: ReportProgress): Promise<void> {
    this.folders.clear();
    const changes = await this.readTrackedMetadata(ids, assertCurrent, onProgress, 'verifyTracked');
    await this.applyChanges(changes, mapping, assertCurrent, true, onProgress);
  }

  private hasUnindexedParent(path: string): boolean {
    for (let separator = path.lastIndexOf('/'); separator >= 0; separator = path.lastIndexOf('/')) {
      path = path.slice(0, separator);
      if (!this.opts.index.get(path)?.isFolder) return true;
    }
    return false;
  }

  private async verifyTrackedInventory(beforeInventory: ReadonlySet<string>, listed: ReadonlyMap<string, DriveNode>, root: string, assertCurrent: () => void,
    onProgress?: ReportProgress): Promise<void> {
    const verify: string[] = [];
    for (const [id, path] of this.byId()) {
      if (!beforeInventory.has(id)) continue;
      const node = listed.get(id);
      const entry = this.opts.index.get(path)!;
      if (!node || (!entry.isFolder && node.headRevisionId && node.headRevisionId !== entry.headRevisionId)) verify.push(id);
    }
    // An absent listing entry is never itself evidence for deletion.
    const current = await this.readTrackedMetadata(verify, assertCurrent, onProgress, 'verifyTracked');
    await this.applyChanges(current, root, assertCurrent, true, onProgress);
  }

  private async applyChanges(changes: Change[], root: string, assertCurrent: () => void, recovering = false,
    onProgress?: ReportProgress, onApplied?: (id: string) => Promise<void>): Promise<void> {
    const tracked = this.byId();
    const depth = (id: string) => (tracked.get(id)?.split('/').length ?? Infinity);
    // Move parents before their descendants, including when the pages reported
    // them in a different order. Resolve the current projection after each move.
    const ordered = changes.filter(c => tracked.has(c.fileId)).sort((a, b) => depth(a.fileId) - depth(b.fileId));
    const removed: string[] = [];
    const failed = new Set<string>();
    const onRead = reportRead(onProgress);
    for (const [done, change] of ordered.entries()) {
      assertCurrent();
      const current = this.byId();
      onProgress?.({ stage: 'applyChanges', done, total: ordered.length, current: current.get(change.fileId) });
      const removalsBefore = removed.length;
      let applied = false;
      try {
        await this.applyChange(change, root, current, removed, assertCurrent, recovering, onRead);
        applied = removed.length === removalsBefore;
      } catch (error) {
        if (isNetworkError(error) || isCancelledError(error)) throw error;
        failed.add(change.fileId);
        this.pendingChanges.set(change.fileId, errorText(error));
        console.error('[gdrive-fod] remote change deferred', change.fileId, error);
      }
      // Persist successful non-removal work outside the error-isolation catch.
      // Removals stay grouped for the existing mass-deletion safeguards.
      if (applied && onApplied) {
        // Retire a prior error durably BEFORE recording successful progress.
        // Otherwise a later timeout can strand an applied ID's stale error.
        if (this.pendingChanges.delete(change.fileId)) await this.savePendingChanges();
        await onApplied(change.fileId);
      }
    }
    assertCurrent();
    if (ordered.length) onProgress?.({ stage: 'applyChanges', done: ordered.length, total: ordered.length });
    const byId = this.byId();
    const deferRemoval = (failedPath: string, error: unknown) => {
      for (const change of ordered) {
        const path = byId.get(change.fileId);
        if (path && (path === failedPath || path.startsWith(`${failedPath}/`))) {
          failed.add(change.fileId);
          this.pendingChanges.set(change.fileId, errorText(error));
        }
      }
    };
    const paths = topLevel(removed);
    // Loss of access can look like deletion. Never let a declined automatic
    // removal become an untracked local file eligible for the upload sweep.
    const blocked = new Set(ordered.filter(c => this.pendingChanges.get(c.fileId) === MASS_REMOVAL_DEFERRED).map(c => byId.get(c.fileId)));
    const approved = paths.length <= MASS_DELETE_THRESHOLD || (!recovering && blocked.size === 0
      && await this.opts.confirmMassDelete?.(paths.length));
    const safe = paths.filter(path => {
      if (approved && ![...blocked].some(p => p && (p === path || p.startsWith(path + '/')))) return true;
      deferRemoval(path, new LocalSyncError(MASS_REMOVAL_DEFERRED));
      return false;
    });
    await this.applyRemovals(safe, deferRemoval, assertCurrent, true, async path => {
      const entry = this.opts.index.get(path);
      if (entry && await this.requestDrive(onRead).isPresentInSyncRoot?.(entry.driveId)) {
        throw new LocalSyncError(`Drive item is present again; retry reconciliation: ${path}`);
      }
    }, onProgress && (progress => onProgress({ stage: 'verifyRemovals', ...progress })));
    assertCurrent();
    for (const change of changes) if (!failed.has(change.fileId)) this.pendingChanges.delete(change.fileId);
    await this.savePendingChanges();
  }

  private async applyChange(change: Change, root: string, byId: Map<string, string>, removed: string[],
    assertCurrent: () => void, recovering: boolean, onRead?: ReportDriveRead): Promise<void> {
    const path = byId.get(change.fileId);
    const entry = path === undefined ? undefined : this.opts.index.get(path);
    if (!entry || path === undefined) return;
    if (change.removed) { removed.push(path); return; }
    if (change.mimeType && !sameMimeType(change.mimeType, entry.mimeType)) {
      throw new LocalSyncError(`Drive item changed type: ${path}`);
    }
    if (change.name !== undefined) assertDriveName(change.name);
    if (change.parents && change.parents.length > 1) throw new LocalSyncError(`Ambiguous Drive ancestry: ${path}`);
    let target: string | null;
    if (recovering) {
      const name = this.nameOf(path, change.name, entry.mimeType);
      if (change.parents?.length !== 1) throw new LocalSyncError(`Ambiguous Drive ancestry: ${path}`);
      target = await this.drivePath(name, change.parents, root, new Map(), true, onRead);
    } else {
      target = await this.targetPath(path, change, entry.mimeType, root, byId, onRead);
    }
    assertCurrent();
    if (target === null) { removed.push(path); return; }
    if (target !== path && !isIgnored(target)) {
      if (this.opts.index.has(target)) throw new LocalSyncError(`Rename destination already tracked: ${target}`);
      const rawTarget = isGoogleNative(entry.mimeType) ? target.slice(0, -3) : target;
      await this.requestDrive(onRead).verifySyncTarget?.(change.fileId, { folder: entry.isFolder, path: rawTarget,
        name: change.name, parentId: change.parents?.[0] });
      assertCurrent();
      await this.moveLocal(path, target, assertCurrent);
    }
    assertCurrent();
    if (!entry.isFolder && !isIgnored(target)) {
      if (this.opts.hasPendingPush?.(target)) throw new LocalSyncError(`Remote edit will retry after the local upload settles: ${target}`);
      const result = await (onRead ? this.opts.pull.refreshFile(target, onRead) : this.opts.pull.refreshFile(target));
      if (result === 'deferred') throw new LocalSyncError(`Remote edit will retry after the local upload settles: ${target}`);
    }
  }

  /** Items still tracked but absent from their folder on the drive (deleted or moved when the
   *  plugin did not see it: no change will report them anymore). Checked one by one:
   *  gone or out of the working root → same rules as a remote deletion; moved elsewhere
   *  in the drive → moved locally to the same place. */
  private async reconcileOrphansNow(paths: string[]): Promise<void> {
    this.folders.clear();
    const rootMappingId = await this.rootMapping();
    const gone: string[] = [];
    let changed = false;
    for (const p of topLevel(paths)) {
      const entry = this.opts.index.get(p);
      if (!entry) continue;
      const st = await this.opts.drive.fileStatus(entry.driveId);
      const target = st.gone ? null : await this.drivePath(this.nameOf(p, st.name, entry.mimeType), st.parents, rootMappingId, this.byId());
      if (target === null) { gone.push(p); continue; }
      if (target === p || isIgnored(target)) continue; // still there: list not up to date yet
      await this.moveLocal(p, target);
      changed = true;
    }
    await this.applyRemovals(gone);
    if (changed || gone.length > 0) this.opts.onRemoteChanges?.();
  }

  /** Repair: checks EVERY tracked item against the drive, in one pass, without relying on the
   *  changes feed. Deleted on the drive or moved out of the working root → vault `.trash`
   *  (same rules as a remote deletion); renamed or moved → put back at the right path.
   *  Then puts back in place the local files no longer tracked that are on the drive,
   *  identical, elsewhere (see relinkLocalFiles). A failing item is counted and skipped. */
  private async repairNow(opts: RepairOptions = {}): Promise<RepairResult> {
    this.folders.clear();
    const { onProgress, onIssue, skip, onChecked } = opts;
    const rootMappingId = await this.rootMapping();
    const result: RepairResult = { renamed: 0, removed: 0, relinked: 0, relinkPending: 0, removalPending: 0, failed: 0 };
    const depth = (p: string) => p.split('/').length;
    // folders before their content: a folder put back in place takes its children along
    const ids = this.opts.index.paths().sort((a, b) => depth(a) - depth(b))
      .map((p) => this.opts.index.get(p)?.driveId)
      .filter((id): id is string => Boolean(id));
    const gone: string[] = [];
    let done = 0;
    for (const id of ids) {
      const byId = this.byId();
      const path = byId.get(id);
      onProgress?.(done++, ids.length, path);
      if (skip?.has(id)) continue;
      if (!path || gone.some((g) => path === g || path.startsWith(`${g}/`))) continue;
      try {
        const st = await this.opts.drive.fileStatus(id);
        const mimeType = this.opts.index.get(path)?.mimeType ?? '';
        const target = st.gone ? null : await this.drivePath(this.nameOf(path, st.name, mimeType), st.parents, rootMappingId, byId);
        if (target === null) { gone.push(path); continue; }
        if (target !== path && !isIgnored(target)) {
          await this.moveLocal(path, target);
          result.renamed++;
        }
        onChecked?.(id);
      } catch (e) {
        if (isNetworkError(e)) throw e; // connection lost (phone asleep…): the pass pauses and resumes
        console.error('[gdrive-fod] repair: item skipped', path, e);
        onIssue?.(path, errorText(e));
        result.failed++;
      }
    }
    onProgress?.(ids.length, ids.length);
    const top = topLevel(gone);
    if (top.length > MASS_DELETE_THRESHOLD) {
      this.pendingRemovals = top;
      result.removalPending = top.length;
    } else {
      await this.applyRemovals(top);
      result.removed = top.length;
    }
    try {
      const r = await this.relinkLocalFiles(rootMappingId, false, onIssue);
      result.relinked = r.relinked;
      result.relinkPending = r.pending;
      result.failed += r.failed;
    } catch (e) {
      if (isNetworkError(e)) throw e;
      console.error('[gdrive-fod] repair: relink skipped', e);
      onIssue?.('', errorText(e));
      result.failed++;
    }
    if (result.renamed + result.removed + result.relinked > 0) this.opts.onRemoteChanges?.();
    return result;
  }

  /** Items gone from the drive found by the last repair, approved by the user: vault `.trash`
   *  (unpushed edits stay tracked and block removal). */
  private async trashPendingNow(): Promise<number> {
    const paths = [...this.pendingRemovals];
    for (const p of paths) {
      await this.removeLocal(p);
      this.pendingRemovals = this.pendingRemovals.filter(path => path !== p);
    }
    if (paths.length > 0) this.opts.onRemoteChanges?.();
    return paths.length;
  }

  /** Puts back in place the local files found by the last repair, approved by the user. */
  private async relinkNow(opts: RepairOptions = {}): Promise<{ relinked: number; failed: number }> {
    this.folders.clear();
    const r = await this.relinkLocalFiles(await this.rootMapping(), true, opts.onIssue, opts.onProgress);
    if (r.relinked > 0) this.opts.onRemoteChanges?.();
    return r;
  }

  /** Local files no longer tracked (moved on the drive while the plugin could not follow,
   *  before 1.11.1) look "local only" and would be uploaded again as duplicates. A file of
   *  the drive with the same name, size AND content (MD5), inside the working root and not
   *  tracked yet, is the same file: the local copy goes to its place and is tracked again.
   *  Left alone: empty files, different content, several identical copies on either side.
   *  More than MASS_DELETE_THRESHOLD files: only once `approved` (returned as pending). */
  private async relinkLocalFiles(
    rootMappingId: string,
    approved: boolean,
    onIssue?: (path: string, reason: string) => void,
    onProgress?: (done: number, total: number, current?: string) => void,
  ): Promise<{ relinked: number; pending: number; failed: number }> {
    const none = { relinked: 0, pending: 0, failed: 0 };
    const { localFiles, drive, vault } = this.opts;
    if (!localFiles || !drive.findByNames || !vault.readBinary) return none;
    const all = localFiles();
    const loose = all.filter((f) => f.size > 0 && !this.opts.index.has(f.path) && !isIgnored(f.path) && !isConflictCopy(f.path));
    if (loose.length === 0) return none;
    const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
    const names = new Set<string>();
    for (const f of loose) {
      const n = baseName(f.path);
      names.add(n);
      names.add(n.normalize('NFD')); // the drive often keeps macOS (NFD) names
    }
    const byName = new Map<string, RemoteFile[]>();
    for (const f of await drive.findByNames([...names])) {
      const k = toNfc(f.name);
      byName.set(k, [...(byName.get(k) ?? []), f]);
    }

    // 1. local fingerprints, only for files with a remote file of the same name and size
    const sums = new Map<string, string>(); // path → md5
    for (const f of loose) {
      const sameSize = (byName.get(baseName(f.path)) ?? []).some((r) => r.md5Checksum && Number(r.size) === f.size);
      if (!sameSize) continue;
      try {
        sums.set(f.path, md5(await vault.readBinary(f.path)));
      } catch (e) {
        console.error('[gdrive-fod] repair: relink skipped', f.path, e);
        onIssue?.(f.path, errorText(e));
      }
    }
    const localTwins = new Map<string, number>(); // name + md5 → count
    for (const [path, sum] of sums) localTwins.set(`${baseName(path)}\u0000${sum}`, (localTwins.get(`${baseName(path)}\u0000${sum}`) ?? 0) + 1);

    // 2. plan: exactly one identical drive file inside the root, not tracked yet
    const byId = this.byId();
    const taken = new Set(all.map((f) => f.path));
    const plan: { path: string; file: RemoteFile; target: string; sum: string }[] = [];
    for (const [path, sum] of sums) {
      if (localTwins.get(`${baseName(path)}\u0000${sum}`) !== 1) continue;
      const same = (byName.get(baseName(path)) ?? []).filter((r) => r.md5Checksum === sum && !byId.has(r.id));
      const placed: { file: RemoteFile; target: string }[] = [];
      for (const file of same) {
        const target = await this.drivePath(baseName(path), file.parents, rootMappingId, byId);
        if (target !== null && !isIgnored(target)) placed.push({ file, target });
      }
      if (placed.length !== 1) continue;
      const { file, target } = placed[0];
      if (target !== path && taken.has(target)) continue; // never overwrite
      plan.push({ path, file, target, sum });
    }
    if (plan.length === 0) return none;
    if (plan.length > MASS_DELETE_THRESHOLD && !approved) return { ...none, pending: plan.length };

    // 3. apply
    let relinked = 0;
    let failed = 0;
    for (const [k, { path, file, target, sum }] of plan.entries()) {
      onProgress?.(k, plan.length, path);
      try {
        const entry: MirrorEntry = {
          driveId: file.id, mimeType: file.mimeType, isFolder: false, hydrated: true, pinned: true,
          headRevisionId: file.headRevisionId, modifiedTime: file.modifiedTime, md5Checksum: sum,
        };
        if (isText(file.mimeType, target) && vault.readText) entry.syncedHash = hashContent(await vault.readText(path));
        // tracked BEFORE the local move: the rename event must not upload it again
        await this.opts.index.set(target, entry);
        await this.opts.state.setFileSynced(target, true);
        if (target !== path) {
          this.opts.beforeLocalMove?.(target);
          try {
            await vault.rename(path, target);
            if (vault.exists && !(await vault.exists(target))) throw new Error(`local move to ${target} did not happen`);
          } catch (e) {
            await untrackPaths(this.opts.index, this.opts.state, target);
            throw e;
          }
          await this.pruneEmptyParents(path);
          this.opts.onRename?.(path, target);
        }
        relinked++;
      } catch (e) {
        if (isNetworkError(e)) throw e;
        console.error('[gdrive-fod] repair: relink skipped', path, e);
        onIssue?.(path, errorText(e));
        failed++;
      }
    }
    onProgress?.(plan.length, plan.length);
    return { relinked, pending: 0, failed };
  }

  private byId(): Map<string, string> {
    const byId = new Map<string, string>(); // driveId → local path (files AND folders)
    for (const p of this.opts.index.paths()) {
      const e = this.opts.index.get(p);
      if (e) byId.set(e.driveId, p);
    }
    return byId;
  }

  /** Local name of an item from its drive name (Google Docs get `.md`), or its current local name. */
  private nameOf(path: string, driveName: string | undefined, mimeType: string): string {
    return driveName ? localName(toNfc(driveName), mimeType) : path.slice(path.lastIndexOf('/') + 1);
  }

  /** Local path matching a drive item: its name under its parents, walked up to the working
   *  root (stops early at a tracked folder). null: outside the working root, or a parent is
   *  no longer reachable. */
  private async drivePath(
    name: string,
    parents: string[],
    rootMappingId: string,
    byId: Map<string, string>,
    strict = false,
    onRead?: ReportDriveRead,
  ): Promise<string | null> {
    const segments = [name];
    let parent: string | undefined = parents[0];
    for (let hops = 0; parent && hops < 64; hops++) {
      if (parent === rootMappingId) return segments.reverse().join('/');
      const known = byId.get(parent);
      if (known !== undefined && this.opts.index.get(known)?.isFolder) return [known, ...segments.reverse()].join('/');
      let folder = this.folders.get(parent);
      if (folder === undefined) {
        const st = await this.opts.drive.fileStatus(parent, onRead);
        folder = st.gone ? null : { name: st.name, parents: st.parents };
        this.folders.set(parent, folder);
      }
      if (strict && folder && (!folder.name || folder.parents.length > 1)) throw new LocalSyncError(`Ambiguous Drive ancestry: ${name}`);
      if (!folder?.name) return null;
      assertDriveName(folder.name);
      segments.push(toNfc(folder.name));
      parent = folder.parents[0];
    }
    if (strict && parent) throw new LocalSyncError(`Unsafe Drive ancestry: ${name}`);
    return null;
  }

  /** Mirrors a drive move locally. Reindexed BEFORE the vault rename: the rename event then
   *  finds the item already tracked at its new path and does not send it back to the drive. */
  private async moveLocal(from: string, to: string, assertCurrent = () => {}): Promise<void> {
    if (await this.opts.vault.exists?.(to)) throw new LocalSyncError(`Rename destination already exists locally: ${to}`);
    assertCurrent();
    await reindexPaths(this.opts.index, this.opts.state, from, to);
    try {
      assertCurrent();
      this.opts.beforeLocalMove?.(to);
      await this.opts.vault.rename(from, to);
    } catch (e) {
      await reindexPaths(this.opts.index, this.opts.state, to, from);
      throw e;
    }
    await this.pruneEmptyParents(from, false, assertCurrent);
    this.opts.onRename?.(from, to);
  }

  /** Removes the local folders left empty by a move, as long as they are not tracked folders. */
  private async pruneEmptyParents(path: string, recoverableOnly = false, assertCurrent = () => {}): Promise<void> {
    const vault = this.opts.vault;
    const parts = path.split('/');
    parts.pop();
    while (parts.length > 0) {
      assertCurrent();
      const dir = parts.join('/');
      if (this.opts.index.has(dir)) break;
      if (vault.trashEmptyFolderToVault) {
        const version = this.opts.localChangeVersion?.();
        const removed = await vault.trashEmptyFolderToVault(dir, () => {
          assertCurrent();
          if (this.opts.index.has(dir) || version !== this.opts.localChangeVersion?.()) {
            throw new LocalSyncError(`Local folder changed before cleanup: ${dir}`);
          }
        });
        if (!removed) break;
      } else {
        if (recoverableOnly || !vault.remove || !vault.isEmptyFolder?.(dir)) break;
        await vault.remove(dir);
      }
      parts.pop();
    }
  }

  private removalPaths(path: string): string[] {
    const under = (p: string) => p === path || p.startsWith(path + '/');
    return [...new Set([path, ...this.opts.index.paths().filter(under), ...(this.opts.localFiles?.() ?? []).map(f => f.path).filter(under)])];
  }

  /** Validate disk baselines and retain a guard for changes during asynchronous
   * reads, including edits to descendants already checked earlier in the pass. */
  private async prepareRemovalGuard(path: string): Promise<() => void> {
    const paths = this.removalPaths(path);
    const entries = new Map(paths.map(p => [p, JSON.stringify(this.opts.index.get(p))]));
    const version = this.opts.localChangeVersion?.();
    for (const p of paths) {
      if (this.opts.hasPendingPush?.(p)) throw new LocalSyncError(`Deletion conflict: local edits are waiting to upload: ${p}`);
      const entry = this.opts.index.get(p);
      if (entry?.isFolder || this.opts.vault.exists && !(await this.opts.vault.exists(p))) continue;
      const vault = this.opts.vault;
      if (!vault.readText || !vault.readBinary) throw new LocalSyncError(`Cannot verify local edits before deletion: ${p}`);
      const unchanged = entry && (!entry.hydrated
        ? (await vault.readBinary(p)).byteLength === 0
        : (isText(entry.mimeType, p)
        ? entry.syncedHash && hashContent(await vault.readText(p)) === entry.syncedHash
        : entry.md5Checksum && md5(await vault.readBinary(p)) === entry.md5Checksum));
      if (!unchanged) throw new LocalSyncError(`Deletion conflict: local edits are preserved at ${p}. Save them elsewhere or resolve the deletion before retrying.`);
    }
    // This guard is synchronous and is called again by the vault adapter after
    // its last asynchronous existence check, immediately before trashLocal.
    return () => {
      const current = this.removalPaths(path);
      if (version !== this.opts.localChangeVersion?.() || current.length !== paths.length
        || current.some(p => !entries.has(p) || entries.get(p) !== JSON.stringify(this.opts.index.get(p)))
        || current.some(p => this.opts.hasPendingPush?.(p))) {
        throw new LocalSyncError(`Deletion conflict: local edits or descendants changed while checking ${path}. Retry after synchronization.`);
      }
    };
  }

  private removeLocal(path: string, assertCurrent = () => {}, recheck?: (path: string) => Promise<void>): Promise<void> {
    const remove = async () => {
      const guard = await this.prepareRemovalGuard(path);
      const assertSafe = () => { assertCurrent(); guard(); };
      await recheck?.(path);
      assertSafe();
      await this.opts.vault.trashToVault(path, assertSafe);
      await untrackPaths(this.opts.index, this.opts.state, path);
      await this.pruneEmptyParents(path, true, assertCurrent);
    };
    return this.opts.locks ? this.opts.locks.runMany(this.removalPaths(path), remove) : remove();
  }

  private async applyRemovals(paths: string[], onFailure?: (path: string, error: unknown) => void, assertCurrent = () => {}, approved = false, recheck?: (path: string) => Promise<void>,
    onProgress?: (progress: ItemProgress) => void): Promise<void> {
    if (paths.length === 0) return;
    const propagate =
      approved || paths.length <= MASS_DELETE_THRESHOLD || ((await this.opts.confirmMassDelete?.(paths.length)) ?? false);
    for (const [done, p] of paths.entries()) {
      assertCurrent();
      onProgress?.({ done, total: paths.length, current: p });
      try {
        if (propagate) await this.removeLocal(p, assertCurrent, recheck);
        else await untrackPaths(this.opts.index, this.opts.state, p);
      } catch (error) {
        if (!onFailure || isNetworkError(error) || isCancelledError(error)) throw error;
        onFailure(p, error);
      }
    }
    onProgress?.({ done: paths.length, total: paths.length });
  }

  /** Expected local path from the current drive name + parent of the changed item;
   *  null when it left the working root. */
  private async targetPath(
    curPath: string,
    c: { name?: string; parents?: string[] },
    mimeType: string,
    rootMappingId: string,
    byId: Map<string, string>,
    onRead?: ReportDriveRead,
  ): Promise<string | null> {
    if (!c.name) return curPath;
    const name = localName(toNfc(c.name), mimeType);
    if (!c.parents?.length) {
      const dir = curPath.split('/').slice(0, -1).join('/');
      return dir ? `${dir}/${name}` : name; // parent unknown: only the name changes
    }
    return this.drivePath(name, c.parents, rootMappingId, byId, false, onRead);
  }
}
