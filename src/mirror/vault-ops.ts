import { Vault, TFile, TFolder, normalizePath, type TAbstractFile } from 'obsidian';
import { hasUnsafeSegment, type VaultOps } from './tree-mirror';

/** True if a path segment starts with '.' WITHOUT being a directory
 *  traversal ('.', '..' — see hasUnsafeSegment, always rejected upstream).
 *  Obsidian's high-level API (getAbstractFileByPath, create, modify, createFolder)
 *  NEVER indexes these dotted paths — only the low-level vault.adapter sees them. For
 *  these paths we therefore always go through the adapter, otherwise every creation throws
 *  "File already exists" (the create succeeds on disk but stays invisible to the API,
 *  which retries a create on the next write). */
export function isDotPath(path: string): boolean {
  return normalizePath(path)
    .split('/')
    .some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..');
}

/** Rejects any path containing a traversal segment. isIgnored() (tree-mirror.ts)
 *  already filters these paths upstream of each caller — this guard is a second barrier
 *  at the layer that actually touches the disk (fail loud, never silent). */
function assertSafePath(p: string): void {
  if (hasUnsafeSegment(p)) throw new Error(`Unsafe path rejected (directory traversal): ${p}`);
}

export class ObsidianVaultOps implements VaultOps {
  /** `trashFile`: `FileManager#trashFile`, which follows the user's deletion preference
   *  (system trash, vault `.trash` or permanent deletion). */
  constructor(
    private vault: Vault,
    private trashFile: (file: TAbstractFile) => Promise<void>,
    private markCreated?: (path: string) => void,
    /** Called before every deletion made by the plugin: it must not be pushed to Drive. */
    private markRemoved?: (path: string) => void,
  ) {}

  async exists(path: string): Promise<boolean> {
    const p = normalizePath(path);
    assertSafePath(p);
    if (isDotPath(p)) return this.vault.adapter.exists(p);
    return this.vault.getAbstractFileByPath(p) !== null;
  }

  async createFolder(path: string): Promise<void> {
    const p = normalizePath(path);
    assertSafePath(p);
    if (isDotPath(p)) {
      if (!(await this.vault.adapter.exists(p))) {
        this.markCreated?.(p);
        await this.vault.adapter.mkdir(p);
      }
      return;
    }
    if (this.vault.getAbstractFileByPath(p) !== null) return;
    this.markCreated?.(p);
    try {
      await this.vault.createFolder(p);
    } catch (e) {
      // Race: another call created the folder between our check and the creation.
      // Idempotent for us — only a real error if the folder still does not exist.
      if (this.vault.getAbstractFileByPath(p) === null) throw e;
    }
  }

  async createStub(path: string): Promise<void> {
    const p = normalizePath(path);
    assertSafePath(p);
    if (isDotPath(p)) {
      if (!(await this.vault.adapter.exists(p))) {
        this.markCreated?.(p);
        await this.vault.adapter.write(p, ''); // create-or-noop, does not truncate an existing file
      }
      return;
    }
    if (this.vault.getAbstractFileByPath(p) === null) {
      this.markCreated?.(p);
      await this.vault.create(p, '');
    }
  }

  async createText(path: string, data: string): Promise<void> {
    const p = normalizePath(path);
    assertSafePath(p);
    if (isDotPath(p)) {
      if (await this.vault.adapter.exists(p)) throw new Error(`File already exists locally: ${p}`);
      this.markCreated?.(p);
      await this.vault.adapter.write(p, data);
      return;
    }
    if (this.vault.getAbstractFileByPath(p)) throw new Error(`File already exists locally: ${p}`);
    this.markCreated?.(p);
    await this.vault.create(p, data);
  }

  async writeText(path: string, data: string): Promise<void> {
    const p = normalizePath(path);
    assertSafePath(p);
    if (isDotPath(p)) {
      this.markCreated?.(p);
      await this.vault.adapter.write(p, data); // create-or-overwrite, never throws
      return;
    }
    const f = this.vault.getAbstractFileByPath(p);
    if (f instanceof TFile) await this.vault.modify(f, data);
    else {
      this.markCreated?.(p);
      await this.vault.create(p, data);
    }
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    const p = normalizePath(path);
    assertSafePath(p);
    if (isDotPath(p)) {
      this.markCreated?.(p);
      await this.vault.adapter.writeBinary(p, data);
      return;
    }
    const f = this.vault.getAbstractFileByPath(p);
    if (f instanceof TFile) await this.vault.modifyBinary(f, data);
    else {
      this.markCreated?.(p);
      await this.vault.createBinary(p, data);
    }
  }

  async readText(path: string): Promise<string> {
    const p = normalizePath(path);
    assertSafePath(p);
    if (isDotPath(p)) return this.vault.adapter.read(p);
    const f = this.vault.getAbstractFileByPath(p);
    if (!(f instanceof TFile)) throw new Error(`File not found: ${path}`);
    return this.vault.read(f);
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const p = normalizePath(path);
    assertSafePath(p);
    if (isDotPath(p)) return this.vault.adapter.readBinary(p);
    const f = this.vault.getAbstractFileByPath(p);
    if (!(f instanceof TFile)) throw new Error(`File not found: ${path}`);
    return this.vault.readBinary(f);
  }

  async remove(path: string): Promise<void> {
    const p = normalizePath(path);
    assertSafePath(p);
    this.markRemoved?.(p);
    if (isDotPath(p)) {
      if (await this.vault.adapter.exists(p)) await this.vault.adapter.trashLocal(p);
      return;
    }
    const f = this.vault.getAbstractFileByPath(p);
    if (f) await this.trashFile(f);
  }

  /** Only for a file whose sync baseline and pending edits were checked by the
   * caller. Eviction must release bytes rather than moving them into `.trash`. */
  async evictFile(path: string): Promise<void> {
    const p = normalizePath(path);
    assertSafePath(p);
    const file = this.vault.getAbstractFileByPath(p);
    if (file && !(file instanceof TFile)) throw new Error(`Cannot evict a folder: ${path}`);
    this.markRemoved?.(p);
    if (isDotPath(p)) {
      if (await this.vault.adapter.exists(p)) await this.vault.adapter.remove(p);
    } else if (file) {
      // This is verified cache eviction: trashing would keep the bytes on mobile.
      await this.vault.delete(file);
    }
  }

  /** Like `remove`, but always to the vault's `.trash`, whatever the deletion preference:
   *  a deletion coming from Drive remains recoverable locally. */
  async trashToVault(path: string, assertSafe?: () => void): Promise<void> {
    const p = normalizePath(path);
    assertSafePath(p);
    const exists = await this.vault.adapter.exists(p);
    assertSafe?.();
    if (exists) {
      this.markRemoved?.(p);
      await this.vault.adapter.trashLocal(p);
    }
  }

  async trashEmptyFolderToVault(path: string, assertSafe: () => void): Promise<boolean> {
    const p = normalizePath(path);
    assertSafePath(p);
    if (!(await this.vault.adapter.exists(p))) return false;
    const { files, folders } = await this.vault.adapter.list(p);
    if (files.length || folders.length) return false;
    assertSafe();
    this.markRemoved?.(p);
    await this.vault.adapter.trashLocal(p);
    return true;
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const op = normalizePath(oldPath);
    const np = normalizePath(newPath);
    assertSafePath(op);
    assertSafePath(np);
    // the file on disk may carry the other Unicode form (NFD names from macOS/Drive)
    const f = this.vault.getAbstractFileByPath(op) ?? this.vault.getAbstractFileByPath(op.normalize('NFD'));
    if (!f) return; // nothing to rename locally
    // creates the destination parent folders if needed (move to a new folder)
    // one level at a time: a vault may not create missing intermediate folders itself
    const parts = np.split('/').slice(0, -1);
    for (let k = 1; k <= parts.length; k++) await this.createFolder(parts.slice(0, k).join('/'));
    await this.vault.rename(f, np);
  }

  isEmptyFolder(path: string): boolean {
    // Dotted folders (rare outside .obsidian, already excluded): not handled by the Vault API;
    // at worst an empty dotted folder is not pruned (benign leak, never a crash).
    const f = this.vault.getAbstractFileByPath(normalizePath(path));
    return f instanceof TFolder && f.children.length === 0;
  }

  listChildren(path: string): { name: string; isFolder: boolean }[] {
    const folder = path === '' ? this.vault.getRoot() : this.vault.getAbstractFileByPath(normalizePath(path));
    if (!(folder instanceof TFolder)) return [];
    return folder.children.map((c) => ({ name: c.name, isFolder: c instanceof TFolder }));
  }

  /** Like listChildren, but ALSO works in dot folders (`.obsidian`).
   *  Obsidian's Vault API does not index paths starting with a dot: only
   *  `vault.adapter` sees them — and it is asynchronous, hence this separate method. */
  async listDir(path: string): Promise<{ name: string; isFolder: boolean }[]> {
    if (!isDotPath(path)) return this.listChildren(path);
    const base = (full: string) => full.split('/').pop() as string;
    try {
      const { files, folders } = await this.vault.adapter.list(normalizePath(path));
      return [
        ...folders.map((f) => ({ name: base(f), isFolder: true })),
        ...files.map((f) => ({ name: base(f), isFolder: false })),
      ];
    } catch {
      return []; // folder missing
    }
  }
}
