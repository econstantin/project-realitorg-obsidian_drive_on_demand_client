import type { PersistAdapter } from '../auth/token-store';
import { toNfc } from '../util/nfc';
import { batchedSave, collectVaultSaves } from '../util/batched-save';

export interface MirrorEntry {
  driveId: string;
  mimeType: string;
  isFolder: boolean;
  hydrated: boolean;
  pinned: boolean;
  headRevisionId?: string;
  modifiedTime?: string;
  md5Checksum?: string;
  syncedHash?: string;
}

export interface PendingNativeLink {
  driveId: string;
  mimeType: string;
  content: string;
}

export class MirrorIndex {
  private entries: Record<string, MirrorEntry> = {};
  private nativeLinks = new Map<string, PendingNativeLink>();

  constructor(private adapter: PersistAdapter) {}

  async load(): Promise<void> {
    const data = await this.adapter.load();
    const e = data.entries;
    // NFC-normalize the keys on load (migrates legacy NFD paths coming from
    // Drive/macOS), so they match Obsidian's NFC paths. See util/nfc.
    this.entries = {};
    if (e && typeof e === 'object') {
      for (const [k, v] of Object.entries(e as Record<string, MirrorEntry>)) {
        this.entries[toNfc(k)] = v;
      }
    }

    this.nativeLinks.clear();
    if (data.pendingNativeLinks && typeof data.pendingNativeLinks === 'object') {
      for (const [path, link] of Object.entries(data.pendingNativeLinks as Record<string, Partial<PendingNativeLink> | null>)) {
        if (typeof link?.driveId === 'string' && typeof link.mimeType === 'string' && typeof link.content === 'string') {
          this.nativeLinks.set(toNfc(path), { driveId: link.driveId, mimeType: link.mimeType, content: link.content });
        }
      }
    }
  }

  private persist = batchedSave(() => this.adapter.save({
    entries: { ...this.entries },
    ...(this.nativeLinks.size > 0 ? { pendingNativeLinks: Object.fromEntries(this.nativeLinks) } : {}),
  }), collectVaultSaves);

  pendingNativeLink(path: string): PendingNativeLink | undefined {
    return this.nativeLinks.get(toNfc(path));
  }

  /** Keep the creation intent separate from tracked IDs until the link exists. */
  async stageNativeLink(path: string, link: PendingNativeLink): Promise<void> {
    const np = toNfc(path);
    const previous = this.nativeLinks.get(np);
    this.nativeLinks.set(np, link);
    try { await this.persist(); }
    catch (error) {
      if (this.nativeLinks.get(np) === link) {
        if (previous) this.nativeLinks.set(np, previous);
        else this.nativeLinks.delete(np);
      }
      throw error;
    }
  }

  async discardPendingNativeLink(path: string, pending: PendingNativeLink): Promise<void> {
    const np = toNfc(path);
    if (this.nativeLinks.get(np) !== pending) throw new Error(`Native link target changed while syncing: ${path}`);
    this.nativeLinks.delete(np);
    try { await this.persist(); }
    catch (error) {
      if (!this.nativeLinks.has(np)) this.nativeLinks.set(np, pending);
      throw error;
    }
  }

  /** Transfer the intent to the mirror in one durable checkpoint. */
  async completeNativeLink(path: string, pending: PendingNativeLink, previous: MirrorEntry | undefined, entry: MirrorEntry): Promise<void> {
    const np = toNfc(path);
    if (this.nativeLinks.get(np) !== pending || this.entries[np] !== previous) {
      throw new Error(`Native link target changed while syncing: ${path}`);
    }
    this.entries[np] = entry;
    this.nativeLinks.delete(np);
    try { await this.persist(); }
    catch (error) {
      if (this.entries[np] === entry) {
        if (previous) this.entries[np] = previous;
        else delete this.entries[np];
        this.nativeLinks.set(np, pending);
      }
      throw error;
    }
  }

  get(path: string): MirrorEntry | undefined {
    return this.entries[toNfc(path)];
  }
  has(path: string): boolean {
    return toNfc(path) in this.entries;
  }
  paths(): string[] {
    return Object.keys(this.entries);
  }

  async set(path: string, entry: MirrorEntry): Promise<void> {
    this.entries[toNfc(path)] = entry;
    await this.persist();
  }

  async delete(path: string): Promise<void> {
    const np = toNfc(path);
    if (np in this.entries) {
      delete this.entries[np];
      await this.persist();
    }
  }

  /** Fully clears the index (e.g. working folder change: the paths
   *  were relative to the old root, they no longer make sense). */
  async clear(): Promise<void> {
    this.entries = {};
    this.nativeLinks.clear();
    await this.persist();
  }

  /** Commit the content baseline and hydrated flag together after the file write. */
  async completeHydration(path: string, expected: MirrorEntry, baseline: { syncedHash: string } | { md5Checksum: string }): Promise<void> {
    const np = toNfc(path);
    const previous = this.entries[np];
    if (previous !== expected || previous.hydrated) throw new Error(`Hydration target changed while writing: ${path}`);
    const completed = { ...previous, ...baseline, hydrated: true };
    this.entries[np] = completed;
    try { await this.persist(); }
    catch (error) {
      // Do not undo a different entry installed while persistence was pending.
      if (this.entries[np] === completed) this.entries[np] = previous;
      throw error;
    }
  }

  async markHydrated(path: string): Promise<void> {
    const e = this.entries[toNfc(path)];
    if (!e) return;
    e.hydrated = true;
    await this.persist();
  }

  async setSyncedHash(path: string, hash: string): Promise<void> {
    const e = this.entries[toNfc(path)];
    if (!e) return;
    e.syncedHash = hash;
    await this.persist();
  }

  async setMd5(path: string, md5: string): Promise<void> {
    const e = this.entries[toNfc(path)];
    if (!e) return;
    e.md5Checksum = md5;
    await this.persist();
  }

  async setRevision(path: string, rev: string): Promise<void> {
    const e = this.entries[toNfc(path)];
    if (!e) return;
    e.headRevisionId = rev;
    await this.persist();
  }
}
