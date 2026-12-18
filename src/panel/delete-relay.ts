import { DeletionConflictError, type DeleteBaseline } from '../drive/drive-client';
import type { PersistAdapter } from '../auth/token-store';
import type { MirrorIndex } from '../mirror/mirror-index';
import type { SelectiveSyncState } from './selective-sync-state';
import { toNfc } from '../util/nfc';

/** Beyond this, a deletion is only propagated to the other side after confirmation:
 *  protects against an unintended mass deletion (or a plugin bug). */
export const MASS_DELETE_THRESHOLD = 10;

/** Paths of `paths` that are not under any other: handling a folder is enough for its content. */
export function topLevel(paths: string[]): string[] {
  const unique = [...new Set(paths)];
  return unique.filter((p) => !unique.some((o) => o !== p && p.startsWith(o + '/')));
}

/** Local deletions made by the plugin itself (unsyncing, working folder change,
 *  deletion coming from Drive). Obsidian emits the same `delete` event for them as for
 *  a user deletion: they must never go out to Drive. A mark covers the path and its
 *  whole subtree, and expires after `ttlMs`. */
export class RecentRemovals {
  private marks = new Map<string, number>();

  constructor(private now: () => number = Date.now, private ttlMs = 60_000) {}

  mark(path: string): void {
    this.marks.set(toNfc(path), this.now());
  }

  covers(path: string): boolean {
    const np = toNfc(path);
    const t = this.now();
    let hit = false;
    for (const [p, at] of this.marks) {
      if (t - at > this.ttlMs) this.marks.delete(p);
      else if (np === p || np.startsWith(p + '/')) hit = true;
    }
    return hit;
  }
}

export interface LocalDeleteRelayOptions {
  adapter?: PersistAdapter;
  rootId?: () => string;
  index: MirrorIndex;
  state: SelectiveSyncState;
  drive: { trashFile(fileId: string, baseline: DeleteBaseline): Promise<void> };
  outbox?: { all(): string[]; remove(path: string): Promise<void> };
  isPluginRemoval: (path: string) => boolean;
  /** More than MASS_DELETE_THRESHOLD items: true if the user confirms. */
  confirmMass: (count: number) => Promise<boolean>;
  delayMs?: number;
  onError?: (path: string, err: unknown) => void;
  onDone?: () => void;
  /** A changed remote item cancels this deletion and is rediscovered normally. */
  onConflict?: (path: string, err: unknown) => void;
}

/** Propagates to Drive a deletion made by the user in the vault: the tracked item
 *  goes to the Drive trash (recoverable for 30 days), never a permanent deletion.
 *  Events are batched (`delayMs`): deleting a folder emits one per file, and the
 *  confirmation threshold applies to the whole batch. */
interface PendingDelete { path: string; driveId: string; root: string; approved: boolean; items: { path: string; driveId: string; isFolder?: boolean; headRevisionId?: string; md5Checksum?: string; deleted?: boolean }[] }

export class LocalDeleteRelay {
  private records = new Map<string, PendingDelete>();
  private timer?: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(private opts: LocalDeleteRelayOptions) {}

  async load(): Promise<void> {
    const data = await this.opts.adapter?.load();
    if (Array.isArray(data?.deletions)) {
      for (const value of data.deletions as PendingDelete[]) {
        if (value && typeof value === 'object' && typeof value.path === 'string' && typeof value.driveId === 'string' && typeof value.root === 'string'
          && Array.isArray(value.items) && value.items.every(i => i && typeof i === 'object' && typeof i.path === 'string' && typeof i.driveId === 'string')) {
          this.records.set(value.driveId, value);
        }
      }
    }
  }

  private async persist(): Promise<void> {
    await this.opts.adapter?.save({ deletions: [...this.records.values()] });
  }

  pendingCount(): number { return this.records.size; }
  isPending(id: string): boolean { return [...this.records.values()].some(r => r.items.some(i => i.driveId === id)); }

  onDelete(path: string): void {
    const np = toNfc(path);
    // checked right away, at emission: the mark of a plugin deletion expires
    if (this.opts.isPluginRemoval(np) || !this.isTracked(np)) return;
    for (const target of this.targets([np])) {
      const entry = this.opts.index.get(target);
      if (!entry || this.records.has(entry.driveId)) continue;
      const items = this.opts.index.paths().filter(p => p === target || p.startsWith(target + '/'))
        .map(p => { const e = this.opts.index.get(p)!; return { path: p, driveId: e.driveId,
          isFolder: e.isFolder, headRevisionId: e.headRevisionId, md5Checksum: e.md5Checksum }; });
      this.records.set(entry.driveId, { path: target, driveId: entry.driveId, root: this.opts.rootId?.() ?? 'root', approved: false, items });
    }
    // Record the event immediately, rather than waiting for the debounce/network attempt.
    const saved = this.queue.then(() => this.persist());
    this.queue = saved.catch(e => this.opts.onError?.(np, e));
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => { void this.flush().catch(() => undefined); }, this.opts.delayMs ?? 1000);
  }

  flush(): Promise<void> {
    window.clearTimeout(this.timer);
    const run = this.queue.then(() => this.apply());
    this.queue = run.catch(() => undefined);
    return run;
  }

  private isTracked(path: string): boolean {
    return this.opts.index.has(path) || this.opts.index.paths().some((p) => p.startsWith(path + '/'));
  }

  /** Tracked items to trash: the path itself if tracked, otherwise its topmost tracked
   *  descendants (local folder never indexed, tracked content). */
  private targets(paths: string[]): string[] {
    const all = this.opts.index.paths();
    return topLevel(paths.flatMap((p) => (this.opts.index.has(p) ? [p] : all.filter((q) => q.startsWith(p + '/')))));
  }

  private async forget(record: PendingDelete): Promise<void> {
    for (const item of record.items) {
      if (this.opts.index.get(item.path)?.driveId !== item.driveId) continue;
      await this.opts.outbox?.remove(item.path);
      await this.opts.index.delete(item.path);
      await this.opts.state.forgetEntry(item.path);
    }
  }

  private async apply(): Promise<void> {
    const roots = topLevel([...this.records.values()].map(r => r.path));
    const records = [...this.records.values()].filter(r => roots.includes(r.path));
    if (!records.length) return;
    const unapproved = records.filter(r => !r.approved);
    const count = unapproved.reduce((sum, r) => sum + Math.max(1, r.items.filter(item => !item.isFolder).length), 0);
    const allowed = count <= MASS_DELETE_THRESHOLD || await this.opts.confirmMass(count);
    if (!allowed) {
      for (const r of unapproved) {
        await this.forget(r);
        for (const item of r.items) this.records.delete(item.driveId);
      }
      await this.persist(); return;
    }
    for (const r of records) r.approved = true;
    await this.persist(); // Approval and IDs must be durable before any remote operation.
    let failure: Error | undefined;
    for (const r of records) {
      try {
        if (r.root !== (this.opts.rootId?.() ?? 'root')) throw new Error('Pending deletions belong to another working folder.');
        // Never trash a folder recursively: neither its revision nor its ETag
        // guards children edited or created by another device. Empty containers
        // remain on Drive; delete only the captured files with per-file guards.
        for (const item of r.items) {
          if (item.isFolder || item.deleted) continue;
          await this.opts.drive.trashFile(item.driveId, { headRevisionId: item.headRevisionId, md5Checksum: item.md5Checksum });
          item.deleted = true;
          await this.persist(); // partial success survives a lost connection/restart
        }
        await this.forget(r);
        for (const item of r.items) this.records.delete(item.driveId);
        await this.persist();
      } catch (e) {
        if (e instanceof DeletionConflictError) {
          // Release the tombstone so the newer remote version can return locally.
          await this.forget(r);
          for (const item of r.items) this.records.delete(item.driveId);
          await this.persist();
          this.opts.onConflict?.(r.path, e);
          continue;
        }
        failure = e instanceof Error ? e : new Error('Drive deletion failed; pending deletions retained.'); this.opts.onError?.(r.path, e); }
    }
    this.opts.onDone?.();
    if (failure) throw failure;
  }
}
