// src/panel/sync-engine.ts
import { isIgnored, type VaultOps } from '../mirror/tree-mirror';
import type { MirrorIndex, MirrorEntry } from '../mirror/mirror-index';
import { LocalSyncError } from '../util/local-sync-error';
import { hashContent } from '../util/content-hash';
import { md5 } from '../util/md5';
import { untrackPaths } from '../mirror/reindex';
import { isText, type Hydrator, type HydrationContent } from '../mirror/hydrator';
import { assertUniqueDrivePaths, DriveClient, isGoogleNative, type DriveMeta, type DriveNode } from '../drive/drive-client';
import type { SelectiveSyncState } from './selective-sync-state';
import type { TreeNode } from './tree-model';
import type { CancelToken } from '../util/cancel-token';

/** URL of the native Google editor (Docs/Sheets/Slides) for a Google-native file. */
export function googleNativeUrl(driveId: string, mimeType: string): string {
  const kind = mimeType.split('.').pop();
  if (kind === 'document') return `https://docs.google.com/document/d/${driveId}/edit`;
  if (kind === 'spreadsheet') return `https://docs.google.com/spreadsheets/d/${driveId}/edit`;
  if (kind === 'presentation') return `https://docs.google.com/presentation/d/${driveId}/edit`;
  return `https://drive.google.com/open?id=${driveId}`;
}

/** Human-readable label of the Google-native file type, for the link note. */
export function googleNativeLabel(mimeType: string): string {
  const kind = mimeType.split('.').pop();
  if (kind === 'document') return 'Google Docs';
  if (kind === 'spreadsheet') return 'Google Sheets';
  if (kind === 'presentation') return 'Google Slides';
  return 'Google Drive';
}

/** Download eligibility only; transfer formats and existing baselines stay unchanged.
 * Native Google documents are small link notes, not downloaded attachments. */
function isNote(path: string, mimeType: string): boolean {
  return /\.(md|canvas|base)$/i.test(path) || isGoogleNative(mimeType);
}

export interface SyncEngineOptions {
  /** Device policy: mobile discovery downloads notes, explicit panel actions download anything. */
  notesOnlyAutomaticDownloads?: boolean;
  /** Remove verified local copies without retaining their bytes in the vault trash. */
  evictLocalFile?: (path: string) => Promise<void>;
  /** Admit new panel operations only while the current root is stable. */
  canRun?: () => boolean;
  /** Native link notes do not download content, so verify their remote membership explicitly. */
  verifyNativeTarget?: (driveId: string) => Promise<void>;
  isPendingDelete?: (driveId: string) => boolean;
  /** Active transfers and pending uploads must finish before freeing local content. */
  hasPending?: (path: string) => boolean;
}

export class SyncEngine {
  private active = new Set<Promise<unknown>>();
  constructor(
    private vault: VaultOps,
    private index: MirrorIndex,
    private hydrator: Hydrator,
    private drive: DriveClient,
    private state: SelectiveSyncState,
    private options: SyncEngineOptions = {},
  ) {}

  /** Wait for admitted work, without serializing nested engine operations. */
  async whenIdle(): Promise<void> {
    while (this.active.size) await Promise.allSettled([...this.active]);
  }

  private run<T>(work: () => Promise<T>): Promise<T> {
    if (this.options.canRun?.() === false) return Promise.reject(new LocalSyncError('Working folder is changing. Try again after it finishes.'));
    const pending = Promise.resolve().then(work);
    this.active.add(pending);
    void pending.then(() => this.active.delete(pending), () => this.active.delete(pending));
    return pending;
  }

  syncFile(node: TreeNode, token?: CancelToken): Promise<void> {
    return this.run(() => this.doSyncFile(node, token));
  }
  syncFileAutomatically(node: TreeNode, token?: CancelToken): Promise<void> {
    return this.run(async () => {
      token?.throwIfCancelled();
      if (!this.options.notesOnlyAutomaticDownloads || (node.meta && isNote(node.path, node.meta.mimeType))) {
        await this.doSyncFile(node, token);
      }
    });
  }
  unsyncFile(path: string, token?: CancelToken): Promise<void> {
    return this.run(() => this.doUnsyncFile(path, token));
  }
  planFolderSync(node: TreeNode, token?: CancelToken): Promise<DriveNode[]> {
    return this.run(() => this.doPlanFolderSync(node, token));
  }
  applyFolderSync(node: TreeNode, nodes: DriveNode[], token?: CancelToken, onFileDone?: (path: string) => void): Promise<{ failed: string[] }> {
    return this.run(() => this.doApplyFolderSync(node, nodes, token, onFileDone));
  }
  applyFolderSyncAutomatically(node: TreeNode, nodes: DriveNode[], token?: CancelToken): Promise<{ failed: string[] }> {
    return this.run(() => this.doApplyFolderSync(node, nodes, token, undefined, true));
  }

  /** Apply one fully validated directory listing. Unlike recursive manual sync,
   * a cancelled discovery keeps completed downloads and does not mark unvisited
   * child directories as fully available offline. */
  syncFolderChildrenAutomatically(node: TreeNode, children: DriveNode[], token?: CancelToken, onFileDone?: (path: string) => void): Promise<{ failed: string[] }> {
    return this.run(() => this.doApplyFolderSync(node, children, token, onFileDone, true, true));
  }

  completeFolderChildrenAutomatically(node: TreeNode, children: DriveNode[], token?: CancelToken): Promise<void> {
    return this.run(async () => {
      token?.throwIfCancelled();
      if (isIgnored(node.path) || this.options.isPendingDelete?.(node.id)) return;
      const folder = this.index.get(node.path);
      if (!folder?.isFolder || folder.driveId !== node.id) return;
      const complete = children.filter(n => !isIgnored(n.path)).every(n => {
        const path = isGoogleNative(n.mimeType) ? SyncEngine.googleNativeLocalPath(n.path) : n.path;
        const entry = this.index.get(path);
        return entry?.driveId === n.id && entry.hydrated && entry.isFolder === n.isFolder
          && (n.isFolder ? this.state.folderState(path) === 'checked' : this.state.isSynced(path));
      });
      if (complete) await this.state.setFolderFull(node.path, [], [], true);
    });
  }

  /** Explicit cleanup only. Validate the entire batch before removing any content. */
  freeAttachments(token?: CancelToken): Promise<number> {
    return this.run(async () => {
      const paths = this.state.allSynced().filter(path => {
        const entry = this.index.get(path);
        return !isNote(path, entry?.mimeType ?? '');
      });
      await this.assertSafeToEvict(paths, token);
      for (const path of paths) await this.doUnsyncFile(path, token);
      return paths.length;
    });
  }

  unsyncFolder(node: TreeNode, token?: CancelToken): Promise<void> {
    return this.run(() => this.doUnsyncFolder(node, token));
  }

  /** Validate content against a stable baseline. The returned guard rechecks the
   * same identity and pending state synchronously at the point of eviction. */
  private async assertSafeToEvict(paths: string[], token?: CancelToken): Promise<() => void> {
    const guards: (() => void)[] = [];
    for (const path of paths) {
      token?.throwIfCancelled();
      if (!(await this.vault.exists(path))) continue;
      const entry = this.index.get(path);
      if (!entry || entry.isFolder || !entry.hydrated) {
        throw new Error(`Cannot free ${path}: local content has no confirmed sync baseline.`);
      }
      // MirrorIndex setters mutate entries in place, so identity alone is insufficient.
      const baseline = { ...entry };
      const verify = () => {
        token?.throwIfCancelled();
        if (this.options.hasPending?.(path)) {
          throw new Error(`Cannot free ${path}: a transfer is active or changes are waiting to upload. Wait for synchronization to finish.`);
        }
        if (this.index.get(path) !== entry || (Object.keys({ ...baseline, ...entry }) as (keyof MirrorEntry)[]).some(key => entry[key] !== baseline[key])) {
          throw new Error(`Cannot free ${path}: its sync baseline changed. Try again after synchronization finishes.`);
        }
      };
      verify();
      const unchanged = isText(baseline.mimeType, path) || isGoogleNative(baseline.mimeType)
        ? Boolean(baseline.syncedHash) && hashContent(await this.vault.readText(path)) === baseline.syncedHash
        : Boolean(baseline.md5Checksum) && md5(await this.vault.readBinary(path)) === baseline.md5Checksum;
      // A read can return an earlier snapshot while an edit or transfer happens.
      verify();
      if (!unchanged) throw new Error(`Cannot free ${path}: local content has not been uploaded. Sync it first.`);
      guards.push(verify);
    }
    return () => { for (const verify of guards) verify(); };
  }

  private async pruneEmptyParents(path: string): Promise<void> {
    const parts = path.split('/');
    parts.pop();
    while (parts.length > 0) {
      const dir = parts.join('/');
      if (this.vault.isEmptyFolder(dir)) {
        await this.vault.remove(dir);
        await this.index.delete(dir);
        parts.pop();
      } else break;
    }
  }

  private async ensureParents(path: string): Promise<void> {
    const parts = path.split('/');
    parts.pop();
    let acc = '';
    for (const p of parts) {
      acc = acc ? `${acc}/${p}` : p;
      await this.vault.createFolder(acc);
    }
  }

  /** Materialize + hydrate a file, never overwriting a pre-existing file. */
  private async materialize(path: string, meta: DriveMeta, prefetched?: HydrationContent, token?: CancelToken): Promise<void> {
    if (isIgnored(path)) return;
    if (await this.vault.exists(path)) {
      const existing = this.index.get(path);
      if (!existing || existing.isFolder || existing.driveId !== meta.id) {
        throw new Error(`File already exists locally; move or rename it before syncing: ${path}`);
      }
      // Only resume a known incomplete download of this same Drive file.
      if (!existing.hydrated) {
        const empty = isText(existing.mimeType, path)
          ? (await this.vault.readText(path)).length === 0
          : (await this.vault.readBinary(path)).byteLength === 0;
        if (!empty) throw new Error(`Cannot retry download over local content: ${path}`);
        await this.hydrator.hydrate(path, prefetched, token);
      } else if (isText(existing.mimeType, path) ? !existing.syncedHash : !existing.md5Checksum) {
        throw new Error(`File already exists locally without a sync baseline: ${path}`);
      }
      return; // never overwrite an unrelated pre-existing file
    }
    await this.ensureParents(path);
    await this.vault.createStub(path);
    const entry: MirrorEntry = {
      driveId: meta.id,
      mimeType: meta.mimeType,
      isFolder: false,
      hydrated: false,
      pinned: true,
      headRevisionId: meta.headRevisionId,
      modifiedTime: meta.modifiedTime,
      md5Checksum: meta.md5Checksum,
    };
    await this.index.set(path, entry);
    await this.hydrator.hydrate(path, prefetched, token);
  }

  /** Effective local .md path of a Google-native file (Docs/Sheets/Slides have no
   *  extension on the Drive side; without .md, Obsidian does not render the file as a note). */
  static googleNativeLocalPath(drivePath: string): string {
    return `${drivePath}.md`;
  }

  /** Google-native file (Docs/Sheets/Slides): no raw downloadable content —
   *  creates a .md note containing a link to the native editor, never pushed/compared
   *  (Google-native mimeType kept in the index → excluded by the isGoogleNative guards).
   *  Returns the local path actually written (path.md), the single source of truth for
   *  the caller: state/index/checkbox must all point to THAT path, not `path`. */
  private async materializeGoogleNativeLink(path: string, meta: DriveMeta): Promise<string> {
    await this.options.verifyNativeTarget?.(meta.id);
    const localPath = SyncEngine.googleNativeLocalPath(path);
    if (isIgnored(localPath)) return localPath;
    if (await this.vault.exists(localPath)) {
      const existing = this.index.get(localPath);
      if (!existing || existing.isFolder || existing.driveId !== meta.id || !existing.syncedHash) {
        throw new Error(`File already exists locally; move or rename it before syncing: ${localPath}`);
      }
      return localPath;
    }
    await this.ensureParents(localPath);
    const url = googleNativeUrl(meta.id, meta.mimeType);
    const label = googleNativeLabel(meta.mimeType);
    const safeName = meta.name.replace(/[[\]]/g, '\\$&');
    const content = `[${safeName}](${url})\n\n*Fichier ${label} — contenu non synchronisé, ce fichier ne contient qu'un lien.*\n`;
    await this.vault.writeText(localPath, content);
    await this.index.set(localPath, {
      driveId: meta.id,
      mimeType: meta.mimeType,
      isFolder: false,
      hydrated: true,
      pinned: true,
      syncedHash: hashContent(content),
      headRevisionId: meta.headRevisionId,
      modifiedTime: meta.modifiedTime,
    });
    return localPath;
  }

  private async doSyncFile(node: TreeNode, token?: CancelToken): Promise<void> {
    token?.throwIfCancelled();
    const meta = node.meta;
    if (meta && this.options.isPendingDelete?.(meta.id)) throw new Error(`Deletion is pending: ${node.path}`);
    if (!meta) return; // "local-only" node: uploaded via CreateManager.uploadLocal, not here
    let localPath = node.path;
    if (isGoogleNative(meta.mimeType)) localPath = SyncEngine.googleNativeLocalPath(node.path);
    if (!(await this.vault.exists(localPath)) || this.index.get(localPath)?.hydrated === false) {
      await this.drive.verifySyncTarget(meta.id, { parentId: meta.parents?.[0], name: meta.name,
        mimeType: meta.mimeType, path: node.path });
      token?.throwIfCancelled();
    }
    if (isGoogleNative(meta.mimeType)) {
      localPath = await this.materializeGoogleNativeLink(node.path, meta);
    } else {
      await this.materialize(node.path, meta);
    }
    await this.state.setFileSynced(localPath, true);
  }

  private removeLocalCopy(path: string, verify: () => void): Promise<void> {
    verify();
    return this.options.evictLocalFile ? this.options.evictLocalFile(path) : this.vault.remove(path);
  }

  private async doUnsyncFile(path: string, token?: CancelToken): Promise<void> {
    token?.throwIfCancelled();
    const verify = await this.assertSafeToEvict([path], token);
    await this.removeLocalCopy(path, verify);
    await this.state.setFileSynced(path, false);
    await this.index.delete(path);
    await this.pruneEmptyParents(path);
  }

  private async doPlanFolderSync(node: TreeNode, token?: CancelToken): Promise<DriveNode[]> {
    return this.drive.subtree(node.id, node.path, token);
  }

  private async doApplyFolderSync(
    node: TreeNode,
    nodes: DriveNode[],
    token?: CancelToken,
    onFileDone?: (path: string) => void,
    automatic = false,
    incremental = false,
  ): Promise<{ failed: string[] }> {
    assertUniqueDrivePaths(nodes);
    if (this.options.isPendingDelete?.(node.id)) throw new Error(`Deletion is pending: ${node.path}`);
    if (isIgnored(node.path)) return { failed: [] };
    if (incremental) {
      for (const folder of [node, ...nodes.filter(n => n.isFolder)]) {
        const entry = this.index.get(folder.path);
        if (entry && (!entry.isFolder || entry.driveId !== folder.id)) throw new Error(`Folder identity changed: ${folder.path}`);
      }
      await this.state.markFolderIncomplete(node.path);
    }
    // Exclude the entire deleted subtree, including children created remotely after
    // the tombstone snapshot. Checking only each child's ID would resurrect it.
    const blockedFolders = nodes.filter(n => n.isFolder && this.options.isPendingDelete?.(n.id)).map(n => n.path);
    const underBlockedFolder = (path: string) => blockedFolders.some(p => path === p || path.startsWith(p + '/'));
    // folders first (shallowest to deepest), then files
    const folders = nodes
      .filter((n) => n.isFolder && !isIgnored(n.path) && !underBlockedFolder(n.path))
      .sort((a, b) => a.path.split('/').length - b.path.split('/').length);
    token?.throwIfCancelled();
    await this.vault.createFolder(node.path);
    // Recursive discovery validates each child folder when its own listing is
    // consumed. Do not create or index it based on its parent's stale listing.
    if (!incremental) for (const f of folders) {
      token?.throwIfCancelled();
      await this.vault.createFolder(f.path);
    }
    // Index the root folder; manual subtree sync also indexes its subfolders.
    await this.index.set(node.path, {
      driveId: node.id, mimeType: node.meta?.mimeType ?? 'application/vnd.google-apps.folder', isFolder: true, hydrated: true, pinned: true,
    });
    if (!incremental) for (const f of folders) {
      await this.index.set(f.path, {
        driveId: f.id, mimeType: f.mimeType, isFolder: true, hydrated: true, pinned: true,
      });
    }
    const candidates = nodes.filter((n) => !n.isFolder && !isIgnored(n.path) && !underBlockedFolder(n.path));
    const notesOnly = automatic && this.options.notesOnlyAutomaticDownloads;
    const files = candidates.filter(n => !notesOnly || isNote(n.path, n.mimeType));
    const cloudOnly = candidates.some(n => notesOnly && !isNote(n.path, n.mimeType) && !this.state.isSynced(n.path));
    const newlyCreatedThisRun: string[] = [];
    const succeeded: string[] = [];
    const failed: string[] = [...blockedFolders];
    // Only network reads overlap. File creation and every durable checkpoint
    // remain ordered; completed reads are used only while this run is current.
    const reads = new Map<number, Promise<{ value?: HydrationContent; error?: unknown; failed?: boolean }>>();
    let nextRead = 0;
    const prefetch = (through: number) => {
      while (incremental && nextRead < files.length && nextRead < through) {
        const n = nextRead++;
        const file = files[n];
        // Limit buffered content and leave attachments on their existing path.
        const size = file.size && /^\d+$/.test(file.size) ? Number(file.size) : NaN;
        if (isGoogleNative(file.mimeType) || !isNote(file.path, file.mimeType)
          || !Number.isSafeInteger(size) || size < 0 || size > 2 * 1024 * 1024) continue;
        const pending = (async () => {
          token?.throwIfCancelled();
          if (this.options.isPendingDelete?.(node.id) || this.options.isPendingDelete?.(file.id)) throw new Error(`Deletion is pending: ${file.path}`);
          if (await this.vault.exists(file.path)) return undefined;
          token?.throwIfCancelled();
          if (this.options.isPendingDelete?.(node.id) || this.options.isPendingDelete?.(file.id)) throw new Error(`Deletion is pending: ${file.path}`);
          return isText(file.mimeType, file.path)
            ? { text: await this.drive.readText(file.id) }
            : { binary: await this.drive.readBinary(file.id) };
        })().then(value => ({ value }), (error: unknown) => ({ error, failed: true }));
        reads.set(n, pending);
      }
    };
    try {
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        token?.throwIfCancelled();
        prefetch(i === 0 ? 1 : i + 4);
        const isNative = isGoogleNative(f.mimeType);
        const localPath = isNative ? SyncEngine.googleNativeLocalPath(f.path) : f.path;
        const alreadyPresent = await this.vault.exists(localPath);
        try {
          if (this.options.isPendingDelete?.(f.id)) throw new Error(`Deletion is pending: ${localPath}`);
          const read = await reads.get(i);
          reads.delete(i);
          token?.throwIfCancelled();
          if (read?.failed) throw read.error;
          // A directory listing or prefetched bytes do not authorize writing at
          // a stale projection after any ancestor moves within the root.
          if (read?.value || !alreadyPresent || this.index.get(localPath)?.hydrated === false) {
            await this.drive.verifySyncTarget(f.id, { parentId: node.id, name: f.name,
              mimeType: f.mimeType, path: f.path });
            token?.throwIfCancelled();
          }
          if (this.options.isPendingDelete?.(node.id) || this.options.isPendingDelete?.(f.id)) throw new Error(`Deletion is pending: ${localPath}`);
          if (isNative) await this.materializeGoogleNativeLink(f.path, f);
          else await this.materialize(f.path, f, read?.value, incremental ? token : undefined);
          await this.state.setFileSynced(localPath, true);
          if (!alreadyPresent) newlyCreatedThisRun.push(localPath);
          succeeded.push(localPath);
        } catch {
          // isolated failure on THIS file: carry on with the next ones, never
          // let a single file block the rest of the folder.
          failed.push(localPath);
        }
        // notify that THIS file is done (success or failure) — lets the UI
        // hide its spinner immediately, without waiting for the whole folder
        onFileDone?.(localPath);
        // re-check afterwards: catches a cancellation that occurred while
        // processing the LAST file of the loop (no next iteration to
        // detect it at the top of the loop)
        token?.throwIfCancelled();
      }
    } catch (e) {
      if (incremental) throw e; // completed discovery downloads remain usable after interruption
      // only a real cancellation (throwIfCancelled, outside the per-file try
      // above) can reach this catch — we undo only what was created
      // DURING this attempt, files already synchronized by a previous
      // run stay intact
      const kept: string[] = [];
      for (const p of newlyCreatedThisRun) {
        let verify: () => void;
        try {
          // The download is cancelled, not permission to discard edits made meanwhile.
          verify = await this.assertSafeToEvict([p]);
        } catch {
          kept.push(p); // Keep individual sync tracking so pending edits can still upload.
          continue;
        }
        await this.removeLocalCopy(p, verify);
        await this.state.setFileSynced(p, false);
        await this.index.delete(p);
        await this.pruneEmptyParents(p);
      }
      if (kept.length > 0) {
        throw new Error(`Cancelled download; kept files with local changes or pending uploads: ${kept.join(', ')}. Sync them before freeing space.`);
      }
      throw e;
    } finally {
      // Root transitions and cancellation must wait for every admitted read.
      await Promise.allSettled([...reads.values()]);
    }
    // only mark the folder "complete" if ALL files succeeded —
    // otherwise its tri-state stays "partial" (some files are synchronized
    // individually, but not all of them), which honestly reflects reality.
    if (incremental) {
      // Progress counts checked files, including attachments left on Drive by policy.
      if (notesOnly) {
        for (const file of candidates.filter(n => !isNote(n.path, n.mimeType))) onFileDone?.(file.path);
      }
      return { failed };
    }
    if (cloudOnly) await this.state.markFolderPartial(node.path);
    if (failed.length === 0 && !cloudOnly) {
      await this.state.setFolderFull(node.path, succeeded, folders.map((f) => f.path), true);
    }
    return { failed };
  }

  /** Unsynchronize EVERYTHING (working folder change): removes every synchronized
   *  file from the vault, prunes empty folders, then resets the state and the index
   *  (their paths were relative to the old root). Files stay on Drive. */
  async unsyncAll(token?: CancelToken): Promise<void> {
    const paths = this.state.allSynced();
    await this.assertSafeToEvict(paths, token);
    for (const p of paths) {
      token?.throwIfCancelled();
      const verify = await this.assertSafeToEvict([p], token);
      await this.removeLocalCopy(p, verify);
      await this.state.setFileSynced(p, false);
      await this.index.delete(p);
      await this.pruneEmptyParents(p);
    }
    await this.state.clear();
    await this.index.clear();
  }

  private async doUnsyncFolder(node: TreeNode, token?: CancelToken): Promise<void> {
    const files = this.state.syncedUnder(node.path);
    await this.assertSafeToEvict(files, token);
    for (const p of files) {
      token?.throwIfCancelled();
      const verify = await this.assertSafeToEvict([p], token);
      await this.removeLocalCopy(p, verify);
      await this.state.setFileSynced(p, false);
      await this.index.delete(p);
      await this.pruneEmptyParents(p);
    }
    await this.state.setFolderFull(node.path, [], [], false);
    await untrackPaths(this.index, this.state, node.path);
    // the folder itself must disappear if it is now empty (including the case
    // of a folder that never contained any synchronized file) — never if it
    // still contains a subfolder or a file not handled by this unsync.
    if (this.vault.isEmptyFolder(node.path)) {
      await this.vault.remove(node.path);
      await this.pruneEmptyParents(node.path);
    }
  }
}
