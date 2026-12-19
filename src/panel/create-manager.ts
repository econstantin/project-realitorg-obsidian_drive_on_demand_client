import type { MirrorIndex, MirrorEntry } from '../mirror/mirror-index';
import type { DriveClient } from '../drive/drive-client';
import type { VaultOps } from '../mirror/tree-mirror';
import type { SelectiveSyncState } from './selective-sync-state';
import { isIgnored } from '../mirror/tree-mirror';
import { hashContent } from '../util/content-hash';
import { isFolder as isDriveFolder } from '../drive/drive-client';
import { guessMimeType } from '../util/mime';
import { toNfc } from '../util/nfc';
import { reindexPaths } from '../mirror/reindex';
import { md5 } from '../util/md5';
import { isConflictCopy } from './conflicts';
import type { OutboxStore } from './outbox';
import type { PersistAdapter } from '../auth/token-store';

export type CreateResult = 'created' | 'skipped';

export interface CreateManagerOptions {
  adapter?: PersistAdapter;
  outbox?: Pick<OutboxStore, 'add' | 'remove'>;
  index: MirrorIndex;
  drive: DriveClient;
  vault: VaultOps;
  state: SelectiveSyncState;
  wasPluginCreated?: (path: string) => boolean;
  /** Drive id of the working root ("root" or a folder). */
  rootId?: () => string;
  /** Also upload what is created in a folder that exists on the drive but is not tracked. */
  autoUpload?: () => boolean;
}

const FOLDER_ENTRY = (driveId: string): MirrorEntry => ({
  driveId, mimeType: 'application/vnd.google-apps.folder', isFolder: true, hydrated: true, pinned: true,
});

const TEXT_EXT = new Set(['md', 'markdown', 'txt', 'csv', 'json', 'xml', 'yaml', 'yml', 'html', 'css', 'js', 'ts', 'org', 'tex']);
function isTextName(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return TEXT_EXT.has(dot >= 0 ? name.slice(dot + 1).toLowerCase() : '');
}

interface PendingRename { driveId: string; oldPath: string; newPath: string; isFolder: boolean; root: string }

export class CreateManager {
  private renames: PendingRename[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private opts: CreateManagerOptions) {}

  async load(): Promise<void> {
    const data = await this.opts.adapter?.load();
    if (Array.isArray(data?.renames)) this.renames = (data.renames as unknown[]).filter((r): r is PendingRename =>
      !!r && typeof r === 'object' && 'oldPath' in r && 'newPath' in r && 'isFolder' in r && 'root' in r && 'driveId' in r && typeof r.driveId === 'string' && typeof r.oldPath === 'string' && typeof r.newPath === 'string'
      && typeof r.isFolder === 'boolean' && typeof r.root === 'string');
  }

  pendingRenameCount(): number { return this.renames.length; }

  private saveRenames(): Promise<void> {
    return this.opts.adapter?.save({ renames: this.renames.map(r => ({ ...r })) }) ?? Promise.resolve();
  }

  /** Translate local destinations back through operations not yet applied to the index. */
  private indexedPath(path: string): string {
    for (const r of [...this.renames].reverse()) {
      if (path === r.newPath || (r.isFolder && path.startsWith(r.newPath + '/'))) {
        const source = this.opts.index.paths().find(p => this.opts.index.get(p)?.driveId === r.driveId) ?? r.oldPath;
        path = source + path.slice(r.newPath.length);
      }
    }
    return path;
  }

  private async applyRename(r: PendingRename): Promise<void> {
    if (r.root !== (this.opts.rootId?.() ?? 'root')) throw new Error('Pending rename belongs to another working folder.');
    // Earlier parent moves change paths, but never the captured Drive identity.
    const source = this.opts.index.paths().find(p => this.opts.index.get(p)?.driveId === r.driveId);
    if (!source) throw new Error('Pending rename identity changed. Local files were preserved; repair tracking before retrying.');
    if (source !== r.newPath) await this.processRename(source, r.newPath, r.isFolder);
    const paths = this.opts.state.allSynced().filter(p => p === r.newPath || (r.isFolder && p.startsWith(r.newPath + '/')));
    // Persist retries before acknowledging the move: edits at destination paths
    // had no synced state while offline and therefore no modify-event retry.
    for (const path of paths) {
      await this.opts.outbox?.add(path);
      const previous = source + path.slice(r.newPath.length);
      if (previous !== path) await this.opts.outbox?.remove(previous);
    }
  }

  private async drainRenames(): Promise<void> {
    for (const r of [...this.renames]) {
      await this.applyRename(r);
      this.renames = this.renames.filter(item => item !== r);
      await this.saveRenames();
    }
  }

  /** Must settle before remote discovery interprets old names or uploads new paths. */
  flushRenames(): Promise<void> {
    const run = this.queue.then(() => this.drainRenames());
    this.queue = run.catch(() => undefined);
    return run;
  }

  handleCreate(path: string, isFolder: boolean): Promise<CreateResult> {
    // serializes creations to avoid races (duplicated intermediate folders)
    const run = this.queue.then(() => this.process(path, isFolder), () => this.process(path, isFolder));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Wait for already queued local uploads before changing the working folder. */
  async whenIdle(): Promise<void> { await this.queue; }

  /** Local move/rename (Obsidian `rename` event). Serialized like creations. */
  handleRename(oldPath: string, newPath: string, isFolder: boolean): Promise<CreateResult> {
    const run = this.queue.then(async () => {
      oldPath = toNfc(oldPath); newPath = toNfc(newPath);
      const pending = this.renames.find(r => r.newPath === oldPath);
      const sourcePath = this.indexedPath(oldPath);
      const entry = this.opts.index.get(sourcePath);
      if (isFolder) {
        for (const r of this.renames) {
          if (r.newPath.startsWith(oldPath + '/')) r.newPath = newPath + r.newPath.slice(oldPath.length);
        }
      }
      if (pending) pending.newPath = newPath;
      else if (entry) this.renames.push({ driveId: entry.driveId, oldPath: sourcePath, newPath, isFolder, root: this.opts.rootId?.() ?? 'root' });
      else return this.processRename(oldPath, newPath, isFolder);
      // A parent renamed after its child must move first, otherwise the child's
      // new destination parent is not tracked yet and could be treated as outside sync.
      if (isFolder) {
        const parentIndex = this.renames.findIndex(r => r.newPath === newPath);
        const childIndex = this.renames.findIndex(r => r.newPath.startsWith(newPath + '/'));
        if (childIndex >= 0 && parentIndex > childIndex) {
          const [parent] = this.renames.splice(parentIndex, 1);
          this.renames.splice(childIndex, 0, parent);
        }
      }
      await this.saveRenames();
      await this.drainRenames();
      return this.opts.index.has(newPath) ? 'created' as const : 'skipped' as const;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Uploads a LOCAL file/folder (greyed out in the panel) under an ALREADY known
   *  Drive folder (the one being explored). Unlike handleCreate, does not depend
   *  on an already tracked ancestor: the Drive parent is provided explicitly. */
  uploadLocal(path: string, isFolder: boolean, parentDriveId: string): Promise<CreateResult> {
    const run = this.queue.then(
      () => this.createUnder(toNfc(path), isFolder, parentDriveId),
      () => this.createUnder(toNfc(path), isFolder, parentDriveId),
    );
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Drive child of a folder by name (dedup; avoids duplicate folders/files).
   *  NFC comparison: a Drive name in NFD (macOS upload) must match the local NFC name,
   *  otherwise a duplicate would be created instead of reusing the existing one. */
  private async childId(parentDriveId: string, name: string, wantFolder: boolean): Promise<string | undefined> {
    const kids = await this.opts.drive.children(parentDriveId);
    const target = toNfc(name);
    const matches = kids.filter(k => toNfc(k.name).toLowerCase() === target.toLowerCase());
    if (matches.length > 1 || matches.some(k => isDriveFolder(k.mimeType) !== wantFolder)) {
      throw new Error(`Ambiguous Drive path: ${name}. Rename the duplicate items in Drive; local and remote contents are preserved.`);
    }
    return matches[0]?.id;
  }

  /** Current selection, not cached Drive metadata, grants automatic-upload permission. */
  private isSelectedFolder(path: string): boolean {
    if (this.opts.state.isUnderFullFolder(path)) return true;
    if (this.opts.state.syncedUnder(path).some((p) => {
      const entry = this.opts.index.get(p);
      return entry && !entry.isFolder && entry.hydrated;
    })) return true;
    return this.opts.state.allFullFolders().some((p) =>
      p.startsWith(path + '/') && this.opts.index.get(p)?.isFolder);
  }

  /** driveId of the parent folder of `path` (creates the missing intermediate folders),
   *  or null if `path` is not under any synced zone. */
  private async resolveParentDriveId(path: string): Promise<string | null> {
    const parts = path.split('/');
    const ancestors: string[] = [];
    for (let i = parts.length - 1; i > 0; i--) ancestors.push(parts.slice(0, i).join('/'));
    let baseIdx = -1;
    let parentDriveId = '';
    for (let i = 0; i < ancestors.length; i++) {
      const e = this.opts.index.get(ancestors[i]);
      if (e && e.isFolder && e.driveId) {
        // A stale, explicitly unselected folder is a boundary: do not bypass it
        // by falling back to a selected ancestor further up the tree.
        if (!this.isSelectedFolder(ancestors[i]) && !this.opts.autoUpload?.()) return null;
        baseIdx = i; parentDriveId = e.driveId; break;
      }
    }
    if (baseIdx < 0) return this.existingDriveFolder(parts.slice(0, -1)); // no tracked ancestor
    // create (or reuse) the missing intermediate folders, from top to bottom
    const missing = ancestors.slice(0, baseIdx).reverse();
    for (const folderPath of missing) {
      const fname = folderPath.split('/').pop() as string;
      let id = await this.childId(parentDriveId, fname, true);
      if (!id) id = (await this.opts.drive.createDriveFolder(parentDriveId, fname)).id;
      await this.opts.index.set(folderPath, FOLDER_ENTRY(id));
      parentDriveId = id;
    }
    return parentDriveId;
  }

  /** Drive folder matching `segments` under the working root, if it already exists
   *  (never created here); null if automatic upload is off or the folder is missing. */
  private async existingDriveFolder(segments: string[]): Promise<string | null> {
    if (!this.opts.rootId || !this.opts.autoUpload?.()) return null;
    let parent = this.opts.rootId();
    for (const name of segments) {
      const id = await this.childId(parent, name, true);
      if (!id) return null;
      parent = id;
    }
    return parent;
  }

  /** Stops tracking `path` and its whole subtree (removes from the index and the state).
   *  The file stays on Drive — it is never deleted on the remote side. */
  private async untrack(path: string): Promise<void> {
    for (const p of this.opts.index.paths()) {
      if (p === path || p.startsWith(path + '/')) {
        await this.opts.index.delete(p);
        await this.opts.state.setFileSynced(p, false);
      }
    }
  }

  private async reindex(oldPath: string, newPath: string): Promise<void> {
    await reindexPaths(this.opts.index, this.opts.state, oldPath, newPath);
  }

  private async processRename(oldPath: string, newPath: string, isFolder: boolean): Promise<CreateResult> {
    oldPath = toNfc(oldPath);
    newPath = toNfc(newPath);
    const oldEntry = this.opts.index.get(oldPath);
    if (!oldEntry && this.opts.index.has(newPath)) return 'skipped';
    if (!oldEntry) {
      // not (yet) tracked → if newPath falls under a synced zone, create it on Drive
      return this.process(newPath, isFolder);
    }
    // already tracked: moved/renamed
    if (isIgnored(newPath)) { await this.untrack(oldPath); return 'skipped'; }
    const newParent = await this.resolveParentDriveId(newPath);
    if (newParent === null) {
      await this.untrack(oldPath); // moved out of the synced zone → stop tracking
      return 'skipped';
    }
    const newName = newPath.split('/').pop() as string;
    await this.opts.drive.moveFile(oldEntry.driveId, { name: newName, addParentId: newParent });
    await this.reindex(oldPath, newPath);
    return 'created';
  }

  private async process(path: string, isFolder: boolean): Promise<CreateResult> {
    if (this.renames.some(r => [r.oldPath, r.newPath].some(p => path === p || path.startsWith(p + '/')))) return 'skipped';
    if (this.opts.wasPluginCreated?.(path)) return 'skipped';
    if (isIgnored(path) || this.opts.index.get(path) || this.opts.index.pendingNativeLink(path) || (!isFolder && isConflictCopy(path))) return 'skipped';
    const parentDriveId = await this.resolveParentDriveId(path);
    if (parentDriveId === null) return 'skipped'; // outside the synced zone
    return this.createUnder(path, isFolder, parentDriveId);
  }

  /** Creates `path` (file or folder) on Drive under `parentDriveId`. For a folder,
   *  also recursively creates its LOCAL content (files created/dropped inside). */
  private async createUnder(path: string, isFolder: boolean, parentDriveId: string): Promise<CreateResult> {
    // conflict copy: stays on this device until resolved
    if (isIgnored(path) || this.opts.index.pendingNativeLink(path) || (!isFolder && isConflictCopy(path))) return 'skipped';
    const name = path.split('/').pop() as string;

    if (isFolder) {
      let id = await this.childId(parentDriveId, name, true);
      if (!id) id = (await this.opts.drive.createDriveFolder(parentDriveId, name)).id;
      await this.opts.index.set(path, FOLDER_ENTRY(id));
      // uploads the folder's local content (recursive)
      for (const child of this.opts.vault.listChildren(path)) {
        await this.createUnder(`${path}/${child.name}`, child.isFolder, id);
      }
      // marks the folder "full" → new files inside are synced automatically
      await this.opts.state.setFolderFull(path, [], [], true);
      return 'created';
    }

    // file: if a file with the same name already exists on Drive → do not duplicate/overwrite
    if (await this.childId(parentDriveId, name, false)) return 'skipped';
    if (isTextName(name)) {
      const content = await this.opts.vault.readText(path);
      const { id, headRevisionId } = await this.opts.drive.createFile(parentDriveId, name, content);
      await this.opts.index.set(path, {
        driveId: id, mimeType: 'text/markdown', isFolder: false, hydrated: true, pinned: true,
        headRevisionId, syncedHash: hashContent(content),
      });
    } else {
      const buffer = await this.opts.vault.readBinary(path);
      const mimeType = guessMimeType(name);
      const { id, headRevisionId, md5Checksum } = await this.opts.drive.createBinaryFile(parentDriveId, name, buffer, mimeType);
      await this.opts.index.set(path, {
        driveId: id, mimeType, isFolder: false, hydrated: true, pinned: true, headRevisionId,
        md5Checksum: md5Checksum ?? md5(buffer),
      });
    }
    await this.opts.state.setFileSynced(path, true);
    return 'created';
  }
}
