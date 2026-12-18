import type { VaultOps } from '../mirror/tree-mirror';
import type { DriveClient } from '../drive/drive-client';
import type { MirrorIndex, MirrorEntry } from '../mirror/mirror-index';
import type { SelectiveSyncState } from './selective-sync-state';
import { hashContent } from '../util/content-hash';
import { md5 } from '../util/md5';
import { conflictName, defaultConflictLabel } from '../util/conflict-name';
import { isText } from '../mirror/hydrator';
import { isGoogleNative } from '../drive/drive-client';
import type { OutboxStore } from './outbox';
import type { PathLocks } from '../util/path-locks';

export interface PushManagerOptions {
  vault: VaultOps;
  drive: DriveClient;
  index: MirrorIndex;
  state: SelectiveSyncState;
  outbox?: OutboxStore;
  debounceMs?: number;
  setTimeoutFn?: (fn: () => void, ms: number) => number;
  clearTimeoutFn?: (h: number) => void;
  onError?: (path: string, err: unknown) => void;
  onConflict?: (path: string, conflictPath: string) => void;
  onStatus?: (kind: 'busy' | 'ok' | 'error') => void;
  now?: () => string;
  /** Shared with PullManager: push and refresh of the same file are serialized. */
  locks?: PathLocks;
}

export class PushManager {
  private timers = new Map<string, number>();
  private debounceMs: number;
  private setT: (fn: () => void, ms: number) => number;
  private clearT: (h: number) => void;

  constructor(private opts: PushManagerOptions) {
    this.debounceMs = opts.debounceMs ?? 2000;
    this.setT = opts.setTimeoutFn ?? ((fn, ms) => window.setTimeout(fn, ms));
    this.clearT = opts.clearTimeoutFn ?? ((h) => window.clearTimeout(h));
  }

  onModify(path: string): void {
    if (!this.opts.state.isSynced(path)) return;
    const existing = this.timers.get(path);
    if (existing) this.clearT(existing);
    this.timers.set(
      path,
      this.setT(() => {
        this.timers.delete(path);
        this.flush(path).catch((e) => this.opts.onError?.(path, e));
      }, this.debounceMs),
    );
  }

  /** Immediately pushes the changes still waiting on the debounce delay (app leaving:
   *  iOS suspends it a few seconds later, the delay would not have time to expire). */
  async flushDebounced(): Promise<void> {
    const paths = [...this.timers.keys()];
    for (const p of paths) {
      this.clearT(this.timers.get(p) as number);
      this.timers.delete(p);
    }
    await Promise.all(paths.map((p) => this.flush(p).catch((e) => this.opts.onError?.(p, e))));
  }

  /** Number of files modified here and not yet pushed. */
  pendingCount(): number {
    return new Set([...this.timers.keys(), ...(this.opts.outbox?.all() ?? [])]).size;
  }

  /** Local changes not yet pushed (delay in progress or outbox). */
  hasPending(path: string): boolean {
    return this.timers.has(path) || (this.opts.outbox?.has(path) ?? false);
  }

  flush(path: string): Promise<void> {
    return this.opts.locks ? this.opts.locks.run(path, () => this.flushNow(path)) : this.flushNow(path);
  }

  private async flushNow(path: string): Promise<void> {
    const entry = this.opts.index.get(path);
    if (!entry || !this.opts.state.isSynced(path)) return;
    if (isGoogleNative(entry.mimeType)) return; // link to a Google document: nothing to push
    if (!isText(entry.mimeType, path)) return this.flushBinary(path, entry);
    const current = () => this.opts.index.get(path) === entry && this.opts.state.isSynced(path);
    const content = await this.opts.vault.readText(path);
    if (!current()) return;
    const h = hashContent(content);
    if (entry.syncedHash === h) { await this.opts.outbox?.remove(path); return; } // no real local change

    this.opts.onStatus?.('busy');
    try {
      // conflict: has the remote moved since our last sync?
      const remote = await this.opts.drive.getRevision(entry.driveId);
      if (!current()) return;
      if (entry.headRevisionId && remote.headRevisionId && remote.headRevisionId !== entry.headRevisionId) {
        const remoteContent = await this.opts.drive.readText(entry.driveId);
        if (!current()) return;
        const rh = hashContent(remoteContent);
        // Real conflict only if the remote CONTENT differs from both what we had
        // synced and what we are pushing: a revision that changes without new content
        // (or with the same content) is not one.
        if (rh !== entry.syncedHash && rh !== h) {
          const label = (this.opts.now ?? (() => defaultConflictLabel()))();
          const cp = conflictName(path, label);
          await this.opts.vault.writeText(cp, remoteContent);
          if (!current()) return;
          this.opts.onConflict?.(path, cp);
        }
      }

      const newRev = await this.opts.drive.updateText(entry.driveId, content);
      if (!current()) return;
      await this.opts.index.setSyncedHash(path, h);
      if (!current()) return;
      if (newRev) await this.opts.index.setRevision(path, newRev);
      if (!current()) return;
      await this.opts.outbox?.remove(path); // push succeeded → no longer pending
      this.opts.onStatus?.('ok');
    } catch (err) {
      // failure (typically offline) → add to the outbox to retry later,
      // guaranteeing no local change is lost even after a restart.
      if (current()) await this.opts.outbox?.add(path);
      this.opts.onStatus?.('error');
      throw err;
    } finally {
      if (!current()) this.opts.onStatus?.('ok');
    }
  }

  /** Binary modified here (annotated PDF, retouched image…): pushed byte for byte. Conflict
   *  if the drive also changed since the last sync (compared by MD5). */
  private async flushBinary(path: string, entry: MirrorEntry): Promise<void> {
    const current = () => this.opts.index.get(path) === entry && this.opts.state.isSynced(path);
    const local = await this.opts.vault.readBinary(path);
    if (!current()) return;
    const lm = md5(local);
    if (entry.md5Checksum === lm) { await this.opts.outbox?.remove(path); return; } // no real local change

    this.opts.onStatus?.('busy');
    try {
      const remote = await this.opts.drive.getRevision(entry.driveId);
      if (!current()) return;
      if (remote.md5Checksum === lm) {
        await this.opts.index.setMd5(path, lm);
        if (!current()) return; // same content on both sides
        if (remote.headRevisionId) await this.opts.index.setRevision(path, remote.headRevisionId);
      } else {
        if (entry.headRevisionId && remote.headRevisionId && remote.headRevisionId !== entry.headRevisionId
          && remote.md5Checksum !== entry.md5Checksum) {
          const cp = conflictName(path, (this.opts.now ?? (() => defaultConflictLabel()))());
          const remoteContent = await this.opts.drive.readBinary(entry.driveId);
          if (!current()) return;
          await this.opts.vault.writeBinary(cp, remoteContent);
          if (!current()) return;
          this.opts.onConflict?.(path, cp);
        }
        const up = await this.opts.drive.updateBinary(entry.driveId, local, entry.mimeType);
        if (!current()) return;
        await this.opts.index.setMd5(path, up.md5Checksum ?? lm);
        if (!current()) return;
        if (up.headRevisionId) await this.opts.index.setRevision(path, up.headRevisionId);
      }
      if (!current()) return;
      await this.opts.outbox?.remove(path);
      this.opts.onStatus?.('ok');
    } catch (err) {
      if (current()) await this.opts.outbox?.add(path);
      this.opts.onStatus?.('error');
      throw err;
    } finally {
      if (!current()) this.opts.onStatus?.('ok');
    }
  }

  /** Pushes synced files whose local content differs from the last sync
   *  with no push scheduled: modified just before the app was suspended or
   *  closed (the 2 s delay dies with it, no event will report them anymore). */
  async pushDirty(): Promise<void> {
    for (const path of this.opts.state.allSynced()) {
      const entry = this.opts.index.get(path);
      // never a non-downloaded file (its local content is not its own) nor one already pending
      if (!entry || entry.isFolder || !entry.hydrated || this.hasPending(path)) continue;
      if (isGoogleNative(entry.mimeType)) continue;
      // Text uses its synced hash; binary files use their last synced MD5.
      const baseline = isText(entry.mimeType, path) ? entry.syncedHash : entry.md5Checksum;
      if (!baseline) continue;
      try {
        if (!(await this.opts.vault.exists(path))) continue;
        await this.flush(path); // compares the content itself, does nothing if unchanged
      } catch {
        // stays in the outbox, retried on the next tick
      }
    }
  }

  /** Retries all pending pushes (outbox). Called by the scheduler when back
   *  online / on every tick. A failure leaves the entry in the outbox for the next tick. */
  async flushPending(): Promise<void> {
    if (!this.opts.outbox) return;
    for (const path of this.opts.outbox.all()) {
      try {
        await this.flush(path);
      } catch {
        // stays in the outbox, retried on the next tick
      }
    }
  }

  dispose(): void {
    for (const t of this.timers.values()) this.clearT(t);
    this.timers.clear();
  }
}
