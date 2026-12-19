import type { MirrorIndex } from '../mirror/mirror-index';
import type { SelectiveSyncState } from './selective-sync-state';
import { reindexPaths, untrackPaths } from '../mirror/reindex';
import type { MirrorEntry } from '../mirror/mirror-index';
import { MASS_DELETE_THRESHOLD, topLevel } from './delete-relay';
import { isIgnored } from '../mirror/tree-mirror';
import { toNfc } from '../util/nfc';
import { isNetworkError } from '../util/network-error';
import { errorText } from '../util/error-text';
import { localName } from '../drive/drive-client';
import type { PersistAdapter } from '../auth/token-store';
import { md5 } from '../util/md5';
import { hashContent } from '../util/content-hash';
import { isText } from '../mirror/hydrator';
import { isConflictCopy } from './conflicts';
import type { PathLocks } from '../util/path-locks';
import { LocalSyncError } from '../util/local-sync-error';

interface RemoteDrive {
  getStartPageToken(): Promise<string>;
  getRootFolderId(): Promise<string>;
  fileStatus(fileId: string): Promise<{ gone: true } | { gone: false; parents: string[]; name?: string }>;
  listChanges(pageToken: string): Promise<{
    changes: { fileId: string; removed: boolean; name?: string; parents?: string[]; mimeType?: string }[];
    newStartPageToken?: string;
    nextPageToken?: string;
  }>;
  /** Files (not folders, not trashed) whose name is one of `names`, wherever they are. */
  findByNames?(names: string[]): Promise<RemoteFile[]>;
}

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
  refreshFile(path: string): Promise<unknown>;
}
interface RemoteVault {
  rename(oldPath: string, newPath: string): Promise<void>;
  /** To the vault's `.trash`, never a permanent deletion. */
  trashToVault(path: string, assertSafe?: () => void): Promise<void>;
  isEmptyFolder?(path: string): boolean;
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
  adapter: PersistAdapter; // persists the changes page token
  onRename?: (oldPath: string, newPath: string) => void;
  /** A NEW file appeared on Drive in a fully synced folder: re-syncs that folder
   *  (materializes the new items, idempotent). */
  resyncFullFolder?: (folderPath: string) => Promise<void>;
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
  private operations: Promise<void> = Promise.resolve();
  private rootMappingId?: { root: string; id: string };
  private pendingChanges = new Map<string, string>();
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

  /** Apply the change feed and report whether a full root discovery is needed. */
  scan(): Promise<boolean> { return this.run(() => this.scanNow()); }
  reconcileOrphans(paths: string[]): Promise<void> { return this.run(() => this.reconcileOrphansNow(paths)); }
  repair(options: RepairOptions = {}): Promise<RepairResult> { return this.run(() => this.repairNow(options)); }
  trashPending(): Promise<number> { return this.run(() => this.trashPendingNow()); }
  relink(options: RepairOptions = {}): Promise<{ relinked: number; failed: number }> { return this.run(() => this.relinkNow(options)); }

  async load(): Promise<void> {
    const d = await this.opts.adapter.load();
    this.token = typeof d.changesToken === 'string' ? d.changesToken : null;
    this.pendingChanges.clear();
    if (Array.isArray(d.pendingChanges)) {
      for (const pending of d.pendingChanges as unknown[]) {
        if (!pending || typeof pending !== 'object') continue;
        const { fileId, reason } = pending as Record<string, unknown>;
        if (typeof fileId === 'string' && typeof reason === 'string') this.pendingChanges.set(fileId, reason);
      }
    }
  }

  private async saveToken(tok: string): Promise<void> {
    this.token = tok;
    const d = await this.opts.adapter.load();
    d.changesToken = tok;
    await this.opts.adapter.save({ ...d });
  }

  /** Remains visible between full scans until every deferred item is resolved. */
  pendingIssue(): string | undefined {
    if (this.pendingChanges.size === 0) return undefined;
    const reason = this.pendingChanges.values().next().value ?? 'Local sync operation failed';
    return `${this.pendingChanges.size} sync item(s) need attention: ${reason}`;
  }

  private async savePendingChanges(): Promise<void> {
    const d = await this.opts.adapter.load();
    d.pendingChanges = [...this.pendingChanges].map(([fileId, reason]) => ({ fileId, reason }));
    await this.opts.adapter.save({ ...d });
  }

  /** Retry IDs using fresh metadata: a later remote edit may have resolved or changed a collision. */
  private async retryPendingChanges(rootMappingId: string): Promise<void> {
    const changes: { fileId: string; removed: boolean; name?: string; parents?: string[] }[] = [];
    for (const fileId of this.pendingChanges.keys()) {
      try {
        const status = await this.opts.drive.fileStatus(fileId);
        changes.push(status.gone ? { fileId, removed: true } : { fileId, removed: false, name: status.name, parents: status.parents });
      } catch (error) {
        if (isNetworkError(error)) throw error;
        this.pendingChanges.set(fileId, errorText(error));
      }
    }
    await this.applyChanges(changes, rootMappingId);
  }

  /** Cache the real id for the current working root, invalidating it on a root change. */
  private async rootMapping(): Promise<string> {
    const root = this.opts.rootId();
    if (this.rootMappingId?.root !== root) {
      const id = root === 'root' ? await this.opts.drive.getRootFolderId() : root;
      this.rootMappingId = { root, id };
    }
    return this.rootMappingId.id;
  }

  /** A complete, unchanged projection of an already-synced file can be handled
   * by applyChanges alone. Structural or uncertain changes need a new inventory. */
  private async classifyChange(
    change: { fileId: string; removed: boolean; name?: string; parents?: string[]; mimeType?: string },
    rootMappingId: string,
    tracked: ReadonlyMap<string, string>,
  ): Promise<'unrelated' | 'incremental' | 'discovery'> {
    if (change.fileId === rootMappingId) return 'discovery';
    const path = tracked.get(change.fileId);
    if (path !== undefined) {
      const entry = this.opts.index.get(path);
      const separator = path.lastIndexOf('/');
      const parentPath = separator < 0 ? '' : path.slice(0, separator);
      const parent = parentPath ? this.opts.index.get(parentPath) : undefined;
      const expectedParent = parentPath ? (parent?.isFolder ? parent.driveId : undefined) : rootMappingId;
      const expectedName = change.name && change.mimeType ? localName(toNfc(change.name), change.mimeType) : undefined;
      return !change.removed && entry && !entry.isFolder && entry.hydrated && this.opts.state.isSynced(path)
        && change.mimeType === entry.mimeType && expectedName === path.slice(separator + 1)
        && change.parents?.length === 1 && change.parents[0] === expectedParent
        ? 'incremental' : 'discovery';
    }
    if (!change.parents?.length) return 'discovery';
    const pending = [...change.parents.map(id => ({ id, depth: 0 }))];
    const visited = new Set<string>();
    while (pending.length) {
      const { id, depth } = pending.pop()!;
      if (id === rootMappingId || tracked.has(id)) return 'discovery';
      if (visited.has(id)) continue;
      if (depth >= 64 || !/^[\w-]+$/.test(id)) return 'discovery';
      visited.add(id);
      let folder = this.folders.get(id);
      if (folder === undefined) {
        try {
          const status = await this.opts.drive.fileStatus(id);
          folder = status.gone ? null : { name: status.name, parents: status.parents };
          this.folders.set(id, folder);
        } catch (error) {
          if (isNetworkError(error)) throw error;
          return 'discovery';
        }
      }
      if (!folder) return 'discovery';
      for (const parent of folder.parents) pending.push({ id: parent, depth: depth + 1 });
    }
    return 'unrelated';
  }

  private async scanNow(): Promise<boolean> {
    this.folders.clear();
    if (!this.token) {
      // first pass: reference point "now" (no history to replay)
      await this.saveToken(await this.opts.drive.getStartPageToken());
      return true;
    }
    const rootMappingId = await this.rootMapping();
    const retrying = this.pendingChanges.size > 0;
    if (retrying) await this.retryPendingChanges(rootMappingId);

    // Persist per-item failures before advancing each page. Unrelated changes
    // continue while blocked items remain retryable after restart.
    let pageToken: string | undefined = this.token;
    const visited = new Set<string>();
    let relevant = retrying;
    let needsDiscovery = retrying;
    while (pageToken) {
      if (visited.has(pageToken)) throw new LocalSyncError('Drive changes pagination repeated a token');
      visited.add(pageToken);
      const r = await this.opts.drive.listChanges(pageToken);
      const tracked = this.byId();
      for (const change of r.changes) {
        const kind = await this.classifyChange(change, rootMappingId, tracked);
        if (kind !== 'unrelated') relevant = true;
        if (kind === 'discovery') { needsDiscovery = true; break; }
      }
      await this.applyChanges(r.changes, rootMappingId);
      const next = r.nextPageToken ?? r.newStartPageToken;
      if (!next) throw new LocalSyncError('Drive changes response omitted its next token');
      if (next !== this.token) await this.saveToken(next);
      pageToken = r.nextPageToken;
    }
    if (relevant) this.opts.onRemoteChanges?.();
    const issue = this.pendingIssue();
    if (issue) throw new LocalSyncError(issue);
    return needsDiscovery;
  }

  private async applyChanges(
    changes: { fileId: string; removed: boolean; name?: string; parents?: string[] }[],
    rootMappingId: string,
  ): Promise<void> {
    const byId = new Map<string, string>(); // driveId → local path (files AND folders)
    for (const p of this.opts.index.paths()) {
      const e = this.opts.index.get(p);
      if (e) byId.set(e.driveId, p);
    }

    const resyncFolders = new Set<string>(); // full-sync folders that received a new file
    const removed: string[] = [];
    const failed = new Set<string>();
    for (const c of changes) {
      try {
        // Earlier folder moves reindex every descendant. Resolve against current paths.
        byId.clear();
        for (const [id, path] of this.byId()) byId.set(id, path);
        await this.applyChange(c, rootMappingId, byId, resyncFolders, removed);
      } catch (e) {
        // connection lost: page redone on the next sweep (token not advanced)
        if (isNetworkError(e)) throw e;
        failed.add(c.fileId);
        this.pendingChanges.set(c.fileId, errorText(e));
        console.error('[gdrive-fod] remote change deferred', c.fileId, e);
      }
    }

    try {
      await this.applyRemovals(topLevel(removed), (failedPath, error) => {
        for (const c of changes) {
          const path = byId.get(c.fileId);
          if (path && (path === failedPath || path.startsWith(`${failedPath}/`))) {
            failed.add(c.fileId);
            this.pendingChanges.set(c.fileId, errorText(error));
          }
        }
      });
    } catch (e) {
      if (isNetworkError(e)) throw e;
      for (const c of changes) {
        const path = byId.get(c.fileId);
        if (path && removed.includes(path)) {
          failed.add(c.fileId);
          this.pendingChanges.set(c.fileId, errorText(e));
        }
      }
      console.error('[gdrive-fod] remote deletions deferred', e);
    }

    // Materializes the new files of the touched full-sync folders (idempotent).
    for (const folderPath of resyncFolders) {
      try {
        await this.opts.resyncFullFolder?.(folderPath);
      } catch (e) {
        if (isNetworkError(e)) throw e;
        for (const c of changes) {
          if (this.resolveParentPath(c, rootMappingId, byId) === folderPath) {
            failed.add(c.fileId);
            this.pendingChanges.set(c.fileId, errorText(e));
          }
        }
      }
    }
    for (const c of changes) if (!failed.has(c.fileId)) this.pendingChanges.delete(c.fileId);
    await this.savePendingChanges();
  }

  private async applyChange(
    c: { fileId: string; removed: boolean; name?: string; parents?: string[] },
    rootMappingId: string,
    byId: Map<string, string>,
    resyncFolders: Set<string>,
    removed: string[],
  ): Promise<void> {
    const curPath = byId.get(c.fileId);
    if (!curPath) {
      // New / untracked file. It is materialized ONLY if its parent folder is
      // fully synced (full) — otherwise sync stays selective (ignored, as before).
      if (!c.removed) {
        const parentPath = this.resolveParentPath(c, rootMappingId, byId);
        if (parentPath !== undefined && this.opts.state.isUnderFullFolder(parentPath)) {
          resyncFolders.add(parentPath);
        }
      }
      return;
    }
    if (c.removed) {
      removed.push(curPath);
      return;
    }
    const entry = this.opts.index.get(curPath);
    if (!entry) return;

    const newPath = await this.targetPath(curPath, c, entry.mimeType, rootMappingId, byId);
    if (newPath === null) {
      removed.push(curPath); // moved out of the working root: gone from the synced drive
      return;
    }
    if (newPath !== curPath && !isIgnored(newPath)) {
      await this.moveLocal(curPath, newPath); // renamed/moved on Drive → locally
      if (!entry.isFolder) await this.opts.pull.refreshFile(newPath);
    } else if (!entry.isFolder) {
      await this.opts.pull.refreshFile(curPath); // content possibly modified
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
  ): Promise<string | null> {
    const segments = [name];
    let parent: string | undefined = parents[0];
    for (let hops = 0; parent && hops < 64; hops++) {
      if (parent === rootMappingId) return segments.reverse().join('/');
      const known = byId.get(parent);
      if (known !== undefined && this.opts.index.get(known)?.isFolder) return [known, ...segments.reverse()].join('/');
      let folder = this.folders.get(parent);
      if (folder === undefined) {
        const st = await this.opts.drive.fileStatus(parent);
        folder = st.gone ? null : { name: st.name, parents: st.parents };
        this.folders.set(parent, folder);
      }
      if (!folder?.name) return null;
      segments.push(toNfc(folder.name));
      parent = folder.parents[0];
    }
    return null;
  }

  /** Mirrors a drive move locally. Reindexed BEFORE the vault rename: the rename event then
   *  finds the item already tracked at its new path and does not send it back to the drive. */
  private async moveLocal(from: string, to: string): Promise<void> {
    if (await this.opts.vault.exists?.(to)) throw new LocalSyncError(`Rename destination already exists locally: ${to}`);
    await reindexPaths(this.opts.index, this.opts.state, from, to);
    this.opts.beforeLocalMove?.(to);
    try {
      await this.opts.vault.rename(from, to);
    } catch (e) {
      await reindexPaths(this.opts.index, this.opts.state, to, from);
      throw e;
    }
    await this.pruneEmptyParents(from);
    this.opts.onRename?.(from, to);
  }

  /** Removes the local folders left empty by a move, as long as they are not tracked folders. */
  private async pruneEmptyParents(path: string): Promise<void> {
    const vault = this.opts.vault;
    if (!vault.isEmptyFolder || !vault.remove) return;
    const parts = path.split('/');
    parts.pop();
    while (parts.length > 0) {
      const dir = parts.join('/');
      if (this.opts.index.has(dir) || !vault.isEmptyFolder(dir)) break;
      await vault.remove(dir);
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

  private removeLocal(path: string): Promise<void> {
    const remove = async () => {
      const assertSafe = await this.prepareRemovalGuard(path);
      assertSafe();
      await this.opts.vault.trashToVault(path, assertSafe);
      await untrackPaths(this.opts.index, this.opts.state, path);
    };
    return this.opts.locks ? this.opts.locks.runMany(this.removalPaths(path), remove) : remove();
  }

  private async applyRemovals(paths: string[], onFailure?: (path: string, error: unknown) => void): Promise<void> {
    if (paths.length === 0) return;
    const propagate =
      paths.length <= MASS_DELETE_THRESHOLD || ((await this.opts.confirmMassDelete?.(paths.length)) ?? false);
    for (const p of paths) {
      try {
        if (propagate) await this.removeLocal(p);
        else await untrackPaths(this.opts.index, this.opts.state, p);
      } catch (error) {
        if (!onFailure || isNetworkError(error)) throw error;
        onFailure(p, error);
      }
    }
  }

  /** Local path of the parent folder of a changed file (root → '', tracked folder → its path). */
  private resolveParentPath(
    c: { parents?: string[] },
    rootMappingId: string,
    byId: Map<string, string>,
  ): string | undefined {
    const parentId = c.parents?.[0];
    if (!parentId) return undefined;
    if (parentId === rootMappingId) return '';
    return byId.get(parentId);
  }

  /** Expected local path from the current drive name + parent of the changed item;
   *  null when it left the working root. */
  private async targetPath(
    curPath: string,
    c: { name?: string; parents?: string[] },
    mimeType: string,
    rootMappingId: string,
    byId: Map<string, string>,
  ): Promise<string | null> {
    if (!c.name) return curPath;
    const name = localName(toNfc(c.name), mimeType);
    if (!c.parents?.length) {
      const dir = curPath.split('/').slice(0, -1).join('/');
      return dir ? `${dir}/${name}` : name; // parent unknown: only the name changes
    }
    return this.drivePath(name, c.parents, rootMappingId, byId);
  }
}
