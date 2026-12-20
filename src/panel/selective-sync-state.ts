import type { PersistAdapter } from '../auth/token-store';
import { batchedSave, collectVaultSaves } from '../util/batched-save';
import { toNfc } from '../util/nfc';

export type CheckState = 'checked' | 'partial' | 'unchecked';

/** Source of truth: `synced` (materialized files). `full` = display
 *  refinement (folders shown as "full"). Persisted under the keys `syncedFiles` and `fullFolders`.
 *  All keys are NFC-normalized: names coming from Drive may be NFD
 *  (macOS upload via Drive Desktop) while Obsidian gives NFC → without a common
 *  normalization, a synced file is no longer recognized (see util/nfc). */
export class SelectiveSyncState {
  private synced = new Set<string>();
  private full = new Set<string>();
  private persistedSynced = new Set<string>();
  private persistedFull = new Set<string>();

  constructor(private adapter: PersistAdapter) {}

  async load(): Promise<void> {
    const d = await this.adapter.load();
    const sf = d.syncedFiles;
    const ff = d.fullFolders;
    // normalize to NFC on load → migrates legacy NFD keys
    this.synced = new Set(Array.isArray(sf) ? (sf as string[]).map(toNfc) : []);
    this.full = new Set(Array.isArray(ff) ? (ff as string[]).map(toNfc) : []);
    this.persistedSynced = new Set(this.synced);
    this.persistedFull = new Set(this.full);
  }

  private persist = batchedSave(async () => {
    const d = await this.adapter.load();
    const synced = [...this.synced];
    const full = [...this.full];
    await this.adapter.save({ ...d, syncedFiles: synced, fullFolders: full });
    this.persistedSynced = new Set(synced);
    this.persistedFull = new Set(full);
  }, collectVaultSaves);

  isSynced(path: string): boolean {
    return this.synced.has(toNfc(path));
  }

  allSynced(): string[] {
    return [...this.synced];
  }

  allFullFolders(): string[] {
    return [...this.full];
  }

  /** Is the path a "full" folder (synced in its entirety), or located under such a
   *  folder? Used to decide whether a NEW file that appeared on Drive must be materialized
   *  automatically (yes if its parent folder is full-sync). */
  isUnderFullFolder(path: string): boolean {
    const np = toNfc(path);
    if (this.full.has(np)) return true;
    for (const f of this.full) if (np.startsWith(f + '/')) return true;
    return false;
  }

  syncedUnder(folderPath: string): string[] {
    const p = toNfc(folderPath) + '/';
    return [...this.synced].filter((s) => s.startsWith(p));
  }

  fileState(path: string): CheckState {
    return this.synced.has(toNfc(path)) ? 'checked' : 'unchecked';
  }

  folderState(path: string): CheckState {
    const np = toNfc(path);
    if (this.full.has(np)) return 'checked';
    const p = np + '/';
    for (const s of this.synced) if (s.startsWith(p)) return 'partial';
    for (const f of this.full) if (f.startsWith(p)) return 'partial';
    return 'unchecked';
  }

  private demoteAncestors(path: string): void {
    const parts = toNfc(path).split('/');
    parts.pop();
    let acc = '';
    for (const seg of parts) {
      acc = acc ? `${acc}/${seg}` : seg;
      this.full.delete(acc);
    }
  }

  async setFileSynced(path: string, on: boolean): Promise<void> {
    const np = toNfc(path);
    if (on) {
      if (this.synced.has(np) && this.persistedSynced.has(np)) return;
      this.synced.add(np);
    } else {
      this.synced.delete(np);
      this.demoteAncestors(np);
    }
    await this.persist();
  }

  /** A filtered discovery cannot claim the entire subtree is available offline.
   * Keep individual files tracked, including manually downloaded attachments. */
  async markFolderPartial(folderPath: string): Promise<void> {
    const np = toNfc(folderPath);
    for (const f of [...this.full]) if (f === np || f.startsWith(np + '/')) this.full.delete(f);
    this.demoteAncestors(np);
    await this.persist();
  }

  /** A directory listing is incomplete until its child directories have been
   * checked. Preserve completed child selections and individual file baselines. */
  async markFolderIncomplete(folderPath: string): Promise<void> {
    const path = toNfc(folderPath);
    const changed = [...this.full, ...this.persistedFull].some(f => f === path || path.startsWith(f + '/'));
    if (!changed) return;
    this.full.delete(path);
    this.demoteAncestors(path);
    await this.persist();
  }

  async setFolderFull(
    folderPath: string,
    filesUnder: string[],
    subFolders: string[],
    on: boolean,
  ): Promise<void> {
    const np = toNfc(folderPath);
    if (on) {
      // Resumed discovery revisits completion bookkeeping for saved folders.
      // Avoid rewriting unchanged state, but retry any selection not yet durable.
      if ([np, ...subFolders].every(folder => this.full.has(folder) && this.persistedFull.has(folder))
        && filesUnder.every(file => this.synced.has(file) && this.persistedSynced.has(file))) return;
      this.full.add(np);
      for (const f of subFolders) this.full.add(toNfc(f));
      for (const file of filesUnder) this.synced.add(toNfc(file));
    } else {
      const p = np + '/';
      this.full.delete(np);
      for (const f of [...this.full]) if (f.startsWith(p)) this.full.delete(f);
      for (const s of [...this.synced]) if (s.startsWith(p)) this.synced.delete(s);
      this.demoteAncestors(np);
    }
    await this.persist();
  }

  /** Forgets `path` and its subtree (files and full folders) without demoting its
   *  parents: a deleted item does not make the folder that contained it "partial". */
  /** Forget one acknowledged deletion without affecting recreated descendants or its parent selection. */
  async forgetEntry(path: string): Promise<void> {
    const np = toNfc(path);
    this.synced.delete(np);
    this.full.delete(np);
    await this.persist();
  }

  async forget(path: string): Promise<void> {
    const np = toNfc(path);
    const under = (s: string) => s === np || s.startsWith(np + '/');
    for (const s of [...this.synced]) if (under(s)) this.synced.delete(s);
    for (const f of [...this.full]) if (under(f)) this.full.delete(f);
    await this.persist();
  }

  /** Forgets the entries under `folderPath` whose direct child no longer exists anywhere
   *  (`childNames`: NFC names present on Drive or locally). A file deleted or
   *  renamed elsewhere before being tracked used to leave its folder "partial" with no child.
   *  True if something was forgotten. */
  async pruneMissingChildren(folderPath: string, childNames: Set<string>): Promise<boolean> {
    const p = toNfc(folderPath) + '/';
    let changed = false;
    for (const set of [this.synced, this.full]) {
      for (const s of [...set]) {
        if (s.startsWith(p) && !childNames.has(s.slice(p.length).split('/')[0])) {
          set.delete(s);
          changed = true;
        }
      }
    }
    if (changed) await this.persist();
    return changed;
  }

  /** Resets all state (e.g. working folder change). */
  async clear(): Promise<void> {
    this.synced.clear();
    this.full.clear();
    await this.persist();
  }
}
