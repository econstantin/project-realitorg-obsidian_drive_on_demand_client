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
import { errorText } from '../util/error-text';
import { isNetworkError } from '../util/network-error';
import { toNfc } from '../util/nfc';
import { PathLocks } from '../util/path-locks';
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
  private materializationLocks = new PathLocks();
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

  /** Apply one fully validated directory listing. Unlike recursive manual sync,
   * a cancelled discovery keeps completed downloads and does not mark unvisited
   * child directories as fully available offline. */
  syncFolderChildrenAutomatically(node: TreeNode, children: DriveNode[], token?: CancelToken, onFileDone?: (path: string) => void): Promise<{ failed: string[]; blockedFolders: string[] }> {
    return this.run(async () => {
      token?.throwIfCancelled();
      if (this.options.isPendingDelete?.(node.id)) throw new Error(`Deletion is pending: ${node.path}`);
      for (const folder of [node, ...children.filter(n => n.isFolder)]) {
        const entry = this.index.get(folder.path);
        if (entry && (!entry.isFolder || entry.driveId !== folder.id)) throw new Error(`Folder identity changed: ${folder.path}`);
      }
      await this.state.markFolderIncomplete(node.path);
      token?.throwIfCancelled();
      await this.vault.createFolder(node.path);
      if (!this.index.has(node.path)) await this.index.set(node.path, {
        driveId: node.id, mimeType: node.meta?.mimeType ?? 'application/vnd.google-apps.folder',
        isFolder: true, hydrated: true, pinned: true,
      });
      return this.applyDiscoveredFiles(node.id, children, token, onFileDone);
    });
  }

  syncRootChildrenAutomatically(rootId: string, children: DriveNode[], token: CancelToken, onFileDone: (path: string) => void): Promise<{ failed: string[]; blockedFolders: string[] }> {
    return this.run(() => this.applyDiscoveredFiles(rootId, children, token, onFileDone));
  }

  private async applyDiscoveredFiles(parentId: string, children: DriveNode[], token?: CancelToken, onFileDone?: (path: string) => void): Promise<{ failed: string[]; blockedFolders: string[] }> {
    const blockedFolders = children.filter(n => n.isFolder && this.options.isPendingDelete?.(n.id)).map(n => n.path);
    const failed: string[] = [];
    const files = children.filter(n => !n.isFolder);
    const expected = (file: DriveNode) => ({ parentId, name: file.name, mimeType: file.mimeType, path: file.path });
    const smallNote = (file: DriveNode) => {
      const size = file.size && /^\d+$/.test(file.size) ? Number(file.size) : Infinity;
      return isGoogleNative(file.mimeType) || (isNote(file.path, file.mimeType) && size <= 2 * 1024 * 1024);
    };
    const allowed = (file: DriveNode) => {
      token?.throwIfCancelled();
      if (this.options.isPendingDelete?.(parentId) || this.options.isPendingDelete?.(file.id)) {
        throw new Error(`Deletion is pending: ${file.path}`);
      }
    };
    for (let i = 0; i < files.length;) {
      token?.throwIfCancelled();
      const batch = [files[i++]];
      while (smallNote(batch[0]) && i < files.length && batch.length < 4 && smallNote(files[i])) batch.push(files[i++]);
      const transferChecks = this.drive.discoveryChecks('transfer');
      const prepared = await Promise.allSettled(batch.map(async (file) => {
        allowed(file);
        if (this.options.notesOnlyAutomaticDownloads && !isNote(file.path, file.mimeType)) return;
        const native = isGoogleNative(file.mimeType);
        const path = native ? SyncEngine.googleNativeLocalPath(file.path) : file.path;
        const exists = await this.vault.exists(path);
        const entry = this.index.get(path);
        const needsWrite = !exists || Boolean(entry && !entry.hydrated && entry.driveId === file.id)
          || (native && Boolean(this.index.pendingNativeLink(path)));
        let content: HydrationContent | undefined;
        if (needsWrite && !native) {
          allowed(file);
          // Check before accessing bytes, including after a move outside the selected root.
          content = isText(file.mimeType, path)
            ? { text: await this.drive.readText(file.id, transferChecks) }
            : { binary: await this.drive.readBinary(file.id, transferChecks) };
        }
        return { path, native, needsWrite, content };
      }));
      token?.throwIfCancelled();

      // Start a new, independent ancestry check only after every admitted download
      // has settled. Siblings begin their checks and local work in the same wave.
      const localChecks = this.drive.discoveryChecks('materialize');
      const results = await Promise.allSettled(batch.map(async (file, j) => {
        const result = prepared[j];
        if (result.status === 'rejected') throw result.reason as unknown;
        if (!result.value) return;
        const { path, native, needsWrite, content } = result.value;
        const verify = async () => {
          if (needsWrite) await this.drive.verifySyncTarget(file.id, expected(file), localChecks);
          allowed(file);
        };
        if (native) {
          await verify();
          await this.materializeGoogleNativeLink(file.path, file, needsWrite, !needsWrite, token);
        } else await this.materialize(path, file, verify, content, token, !needsWrite);
        await this.state.setFileSynced(path, true);
      }));
      token?.throwIfCancelled();
      for (const [j, result] of results.entries()) {
        const file = batch[j];
        if (result.status === 'rejected') {
          if (isNetworkError(result.reason)) throw result.reason as unknown;
          failed.push(`${file.path}: ${errorText(result.reason)}`);
        }
        onFileDone?.(file.path);
      }
    }
    return { failed, blockedFolders };
  }

  discoveryIdentities(): Map<string, string> {
    const identities = new Map<string, string>();
    for (const path of this.index.paths()) {
      const entry = this.index.get(path)!;
      const previous = identities.get(entry.driveId);
      if (previous !== undefined) throw new LocalSyncError(`Drive item is already tracked at two paths: ${previous}, ${path}`);
      identities.set(entry.driveId, path);
    }
    return identities;
  }

  /** Saved remote listings can skip work only while device identities and
   * materialization still match. A mismatch requests a fresh, guarded listing. */
  async canReuseDiscovery(id: string, path: string, children: DriveNode[]): Promise<boolean> {
    if (this.options.isPendingDelete?.(id)) return false;
    if (path) {
      const entry = this.index.get(path);
      if (!entry?.isFolder || entry.driveId !== id || !await this.vault.exists(path)) return false;
    }
    for (const node of children) {
      if (this.options.isPendingDelete?.(node.id)) return false;
      const local = isGoogleNative(node.mimeType) ? SyncEngine.googleNativeLocalPath(node.path) : node.path;
      const entry = this.index.get(local);
      if (entry && (entry.driveId !== node.id || entry.isFolder !== node.isFolder)) return false;
      if (node.isFolder || (this.options.notesOnlyAutomaticDownloads && !isNote(node.path, node.mimeType))) continue;
      if (!entry?.hydrated || this.index.pendingNativeLink(local) || !await this.vault.exists(local)) return false;
      if (isText(entry.mimeType, local) ? !entry.syncedHash : !entry.md5Checksum) return false;
    }
    return true;
  }

  /** Restore an ancestor temporarily demoted by a targeted check only if
   * its previous offline coverage still exists and every targeted branch is full. */
  preserveFullAncestors(targets: string[]): (token: CancelToken) => Promise<void> {
    const under = (path: string, parent: string) => path.startsWith(parent + '/');
    const full = this.state.allFullFolders();
    const ancestors = full.flatMap(path => {
      const branches = targets.filter(target => under(target, path));
      return branches.length ? [{
        path, branches, selectedFiles: this.state.syncedUnder(path),
        untouchedFolders: full.filter(folder => under(folder, path)
          && !branches.some(branch => folder === branch || under(folder, branch) || under(branch, folder))),
      }] : [];
    });
    return async token => {
      for (const { path, branches, selectedFiles, untouchedFolders } of ancestors) {
        token.throwIfCancelled();
        if (selectedFiles.every(file => this.state.isSynced(file))
          && [...branches, ...untouchedFolders].every(folder => this.state.folderState(folder) === 'checked')) {
          await this.state.setFolderFull(path, [], [], true);
        }
      }
    };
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

  private materialize(path: string, meta: DriveMeta, prepare?: () => void | Promise<void>,
    prefetched?: HydrationContent, token?: CancelToken, existingOnly = false): Promise<void> {
    return this.materializationLocks.run(toNfc(path), async () => {
      await prepare?.();
      await this.materializeFile(path, meta, prefetched, token, existingOnly);
    });
  }

  /** Materialize + hydrate a file, never overwriting a pre-existing file. */
  private async materializeFile(path: string, meta: DriveMeta, prefetched?: HydrationContent, token?: CancelToken, existingOnly = false): Promise<void> {
    token?.throwIfCancelled();
    if (isIgnored(path)) return;
    const pending = this.index.pendingNativeLink(path);
    if (pending) {
      if (existingOnly || await this.vault.exists(path)) {
        throw new LocalSyncError(`Another Drive item has a pending native link at ${path}`);
      }
      token?.throwIfCancelled();
      await this.index.discardPendingNativeLink(path, pending);
    }
    if (await this.vault.exists(path)) {
      const existing = this.index.get(path);
      if (!existing || existing.isFolder || existing.driveId !== meta.id) {
        throw new Error(`File already exists locally; move or rename it before syncing: ${path}`);
      }
      // Only resume a known incomplete download of this same Drive file.
      if (!existing.hydrated) {
        if (existingOnly) throw new Error(`Local discovery target changed: ${path}`);
        const local = isText(existing.mimeType, path) ? await this.vault.readText(path) : await this.vault.readBinary(path);
        const empty = typeof local === 'string' ? local.length === 0 : local.byteLength === 0;
        if (empty) await this.hydrator.hydrate(path, prefetched, token);
        else {
          // The prior process may have written the bytes and stopped before
          // committing the baseline. Adopt only an exact match, without writing.
          const downloaded = prefetched && ('text' in prefetched ? prefetched.text : prefetched.binary);
          if (!downloaded) throw new Error(`Cannot retry download over local content: ${path}`);
          const remoteBytes = downloaded instanceof ArrayBuffer ? new Uint8Array(downloaded) : undefined;
          const equal = typeof local === 'string' ? local === downloaded
            : remoteBytes && local.byteLength === remoteBytes.byteLength
              && new Uint8Array(local).every((byte, i) => byte === remoteBytes[i]);
          if (!equal) throw new Error(`Cannot retry download over local content: ${path}`);
          token?.throwIfCancelled();
          await this.index.completeHydration(path, existing,
            typeof local === 'string' ? { syncedHash: hashContent(local) } : { md5Checksum: md5(local) });
        }
      } else if (isText(existing.mimeType, path) ? !existing.syncedHash : !existing.md5Checksum) {
        throw new Error(`File already exists locally without a sync baseline: ${path}`);
      }
      return; // never overwrite an unrelated pre-existing file
    }
    if (existingOnly) throw new Error(`Local discovery target changed: ${path}`);
    token?.throwIfCancelled();
    await this.ensureParents(path);
    token?.throwIfCancelled();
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
    if (prefetched) {
      // Record ownership before creating the placeholder. After a restart the
      // same ID can be resumed whether the placeholder exists yet or not.
      await this.index.set(path, entry);
      token?.throwIfCancelled();
      if (this.vault.createText) await this.vault.createText(path, '');
      else {
        if (await this.vault.exists(path)) throw new LocalSyncError(`File already exists locally: ${path}`);
        token?.throwIfCancelled();
        await this.vault.createStub(path);
      }
    } else {
      await this.vault.createStub(path);
      await this.index.set(path, entry);
    }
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
  private async materializeGoogleNativeLink(path: string, meta: DriveMeta, verified = false, existingOnly = false, token?: CancelToken): Promise<string> {
    const localPath = SyncEngine.googleNativeLocalPath(path);
    if (isIgnored(localPath)) return localPath;
    return this.materializationLocks.run(toNfc(localPath), async () => {
      token?.throwIfCancelled();
      if (!verified && !existingOnly) await this.options.verifyNativeTarget?.(meta.id);
      const exists = await this.vault.exists(localPath);
      const existing = this.index.get(localPath);
      let pending = this.index.pendingNativeLink(localPath);
      const matches = (entry: { driveId: string; mimeType: string }) =>
        entry.driveId === meta.id && entry.mimeType === meta.mimeType;
      if ((exists && pending && !matches(pending)) || (existing && (existing.isFolder || !matches(existing)))) {
        throw new LocalSyncError(`Local path belongs to another Drive item: ${localPath}`);
      }
      if (pending && !matches(pending)) pending = undefined; // Reassign an intent only while the path is absent.
      if (exists && !pending) {
        if (!existing?.hydrated || !existing.syncedHash) {
          throw new LocalSyncError(`File already exists locally; move or rename it before syncing: ${localPath}`);
        }
        return localPath;
      }
      if (existingOnly) throw new LocalSyncError(`Local discovery target changed: ${localPath}`);
      if (this.options.isPendingDelete?.(meta.id)) throw new LocalSyncError(`Deletion is pending: ${localPath}`);
      token?.throwIfCancelled();

      if (!exists) {
        await this.ensureParents(localPath);
        token?.throwIfCancelled();
        if (!pending) {
          const url = googleNativeUrl(meta.id, meta.mimeType);
          const label = googleNativeLabel(meta.mimeType);
          const name = meta.name.replace(/[[\]]/g, '\\$&');
          const content = `[${name}](${url})\n\n*Fichier ${label} — contenu non synchronisé, ce fichier ne contient qu'un lien.*\n`;
          pending = { driveId: meta.id, mimeType: meta.mimeType, content };
          await this.index.stageNativeLink(localPath, pending);
        }
        token?.throwIfCancelled();
        // The durable save can outlast the earlier discovery path check.
        await this.drive.verifySyncTarget(meta.id, {
          parentId: meta.parents?.[0], name: meta.name, mimeType: meta.mimeType, path,
        });
        token?.throwIfCancelled();
        if (this.options.isPendingDelete?.(meta.id)) throw new LocalSyncError(`Deletion is pending: ${localPath}`);
        if (this.vault.createText) await this.vault.createText(localPath, pending.content);
        else {
          if (await this.vault.exists(localPath)) throw new LocalSyncError(`File already exists locally: ${localPath}`);
          token?.throwIfCancelled();
          await this.vault.writeText(localPath, pending.content);
        }
      }
      if (!pending || await this.vault.readText(localPath) !== pending.content) {
        throw new LocalSyncError(`Cannot finish Google-native link with local edits: ${localPath}. Move the local file out of the synced vault or restore the generated link to retry.`);
      }
      token?.throwIfCancelled();
      await this.index.completeNativeLink(localPath, pending, existing, {
        driveId: meta.id,
        mimeType: meta.mimeType,
        isFolder: false,
        hydrated: true,
        pinned: true,
        syncedHash: hashContent(pending.content),
        headRevisionId: meta.headRevisionId,
        modifiedTime: meta.modifiedTime,
      });
      return localPath;
    });
  }

  private async doSyncFile(node: TreeNode, token?: CancelToken): Promise<void> {
    token?.throwIfCancelled();
    const meta = node.meta;
    if (meta && this.options.isPendingDelete?.(meta.id)) throw new Error(`Deletion is pending: ${node.path}`);
    if (!meta) return; // "local-only" node: uploaded via CreateManager.uploadLocal, not here
    let localPath = node.path;
    if (isGoogleNative(meta.mimeType)) localPath = SyncEngine.googleNativeLocalPath(node.path);
    if (!(await this.vault.exists(localPath)) || this.index.get(localPath)?.hydrated === false
      || (isGoogleNative(meta.mimeType) && this.index.pendingNativeLink(localPath))) {
      await this.drive.verifySyncTarget(meta.id, { parentId: meta.parents?.[0], name: meta.name,
        mimeType: meta.mimeType, path: node.path });
      token?.throwIfCancelled();
    }
    if (isGoogleNative(meta.mimeType)) {
      localPath = await this.materializeGoogleNativeLink(node.path, meta, false, false, token);
    } else {
      await this.materialize(node.path, meta, () => token?.throwIfCancelled());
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
  ): Promise<{ failed: string[] }> {
    assertUniqueDrivePaths(nodes);
    if (this.options.isPendingDelete?.(node.id)) throw new Error(`Deletion is pending: ${node.path}`);
    if (isIgnored(node.path)) return { failed: [] };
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
    for (const f of folders) {
      token?.throwIfCancelled();
      await this.vault.createFolder(f.path);
    }
    // Index the root folder; manual subtree sync also indexes its subfolders.
    await this.index.set(node.path, {
      driveId: node.id, mimeType: node.meta?.mimeType ?? 'application/vnd.google-apps.folder', isFolder: true, hydrated: true, pinned: true,
    });
    for (const f of folders) {
      await this.index.set(f.path, {
        driveId: f.id, mimeType: f.mimeType, isFolder: true, hydrated: true, pinned: true,
      });
    }
    const files = nodes.filter(n => !n.isFolder && !isIgnored(n.path) && !underBlockedFolder(n.path));
    const newlyCreatedThisRun: string[] = [];
    const succeeded: string[] = [];
    const failed: string[] = [...blockedFolders];
    try {
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        token?.throwIfCancelled();
        const isNative = isGoogleNative(f.mimeType);
        const localPath = isNative ? SyncEngine.googleNativeLocalPath(f.path) : f.path;
        const alreadyPresent = await this.vault.exists(localPath);
        try {
          if (this.options.isPendingDelete?.(f.id)) throw new Error(`Deletion is pending: ${localPath}`);
          if (!alreadyPresent || this.index.get(localPath)?.hydrated === false
            || (isNative && this.index.pendingNativeLink(localPath))) {
            await this.drive.verifySyncTarget(f.id, { parentId: f.parents?.[0] ?? (f.path.split('/').length === node.path.split('/').length + 1 ? node.id : undefined), name: f.name, mimeType: f.mimeType, path: f.path });
            token?.throwIfCancelled();
          }
          if (this.options.isPendingDelete?.(node.id) || this.options.isPendingDelete?.(f.id)) throw new Error(`Deletion is pending: ${localPath}`);
          if (isNative) await this.materializeGoogleNativeLink(f.path, f, false, false, token);
          else {
            // An admitted manual transfer finishes its baseline so rollback can
            // safely distinguish files it created from subsequent local edits.
            await this.materialize(f.path, f, () => token?.throwIfCancelled());
          }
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
    }
    // Partial selections retain the completed individual files.
    if (failed.length === 0) {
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
