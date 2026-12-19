import type { VaultOps } from '../mirror/tree-mirror';
import type { DriveClient, DriveMeta, ReportDriveRead } from '../drive/drive-client';
import type { MirrorIndex } from '../mirror/mirror-index';
import type { SelectiveSyncState } from './selective-sync-state';
import { hashContent } from '../util/content-hash';
import { md5 } from '../util/md5';
import { conflictName, defaultConflictLabel } from '../util/conflict-name';
import { isText } from '../mirror/hydrator';
import { isGoogleNative } from '../drive/drive-client';
import type { PathLocks } from '../util/path-locks';
import { isNetworkError } from '../util/network-error';
import { errorText } from '../util/error-text';

export type RefreshResult = 'up-to-date' | 'pulled' | 'conflict' | 'not-synced' | 'deferred';
type ContentHint = Pick<DriveMeta, 'headRevisionId' | 'md5Checksum'> & { fileId: string };

export interface PullManagerOptions {
  vault: VaultOps;
  drive: DriveClient;
  index: MirrorIndex;
  state: SelectiveSyncState;
  onConflict?: (path: string, conflictPath: string) => void;
  onStatus?: (kind: 'busy' | 'ok' | 'error') => void;
  now?: () => string;
  /** Shared with PushManager: push and refresh of the same file are serialized. */
  locks?: PathLocks;
  /** Local changes waiting to be pushed: do not refresh, the push takes care of it
   *  (and checks for a conflict itself). */
  hasLocalPending?: (path: string) => boolean;
}

export class PullManager {
  constructor(private opts: PullManagerOptions) {}

  private label(): string {
    return (this.opts.now ?? (() => defaultConflictLabel()))();
  }

  refreshFile(path: string, report?: ReportDriveRead, knownContent?: ContentHint): Promise<RefreshResult> {
    const refresh = () => this.refreshNow(path, report, knownContent);
    return this.opts.locks ? this.opts.locks.run(path, refresh) : refresh();
  }

  private async refreshNow(path: string, report?: ReportDriveRead, knownContent?: ContentHint): Promise<RefreshResult> {
    const entry = this.opts.index.get(path);
    if (!entry || !this.opts.state.isSynced(path)) return 'not-synced';
    const driveId = entry.driveId;
    const isCurrent = () => this.opts.index.get(path) === entry
      && entry.driveId === driveId && this.opts.state.isSynced(path);
    if (isGoogleNative(entry.mimeType)) return 'up-to-date'; // static link, nothing to re-download/compare
    if (this.opts.hasLocalPending?.(path)) return 'deferred';
    // A matching feed revision needs no transfer. Changed/unknown revisions
    // still take the normal live metadata and authorized download path.
    if (entry.hydrated && knownContent?.fileId === driveId && knownContent.headRevisionId
      && knownContent.headRevisionId === entry.headRevisionId
      && (!knownContent.md5Checksum || !entry.md5Checksum || knownContent.md5Checksum === entry.md5Checksum)) return 'up-to-date';
    const drive = report ? this.opts.drive.withRequestProgress(report) : this.opts.drive;
    const remote = await drive.getRevision(driveId);
    if (!isCurrent()) return 'not-synced';
    if (!remote.headRevisionId || remote.headRevisionId === entry.headRevisionId) return 'up-to-date';

    this.opts.onStatus?.('busy');
    try {
      if (!isText(entry.mimeType, path)) {
        // binary: compared by MD5 (the one the drive gives), never line by line
        const base = entry.md5Checksum;
        if (remote.md5Checksum && remote.md5Checksum === base) {
          if (!isCurrent()) return 'not-synced';
          await this.opts.index.setRevision(path, remote.headRevisionId); // only the metadata changed
          return 'up-to-date';
        }
        // Download first: the user may edit while the network request is pending.
        const buffer = await drive.readBinary(driveId);
        if (!isCurrent()) return 'not-synced';
        const local = await this.opts.vault.readBinary(path);
        if (!isCurrent()) return 'not-synced';
        const lm = md5(local);
        if (remote.md5Checksum && lm === remote.md5Checksum) {
          if (!isCurrent()) return 'not-synced';
          await this.opts.index.setRevision(path, remote.headRevisionId);
          if (!isCurrent()) return 'not-synced';
          await this.opts.index.setMd5(path, lm);
          return 'up-to-date';
        }
        if (!base || lm === base) {
          // no local modification → take the drive version
          if (!isCurrent()) return 'not-synced';
          await this.opts.vault.writeBinary(path, buffer);
          if (!isCurrent()) return 'not-synced';
          await this.opts.index.setMd5(path, md5(buffer));
          if (!isCurrent()) return 'not-synced';
          await this.opts.index.setRevision(path, remote.headRevisionId);
          return 'pulled';
        }
        // modified on both sides → copy of the drive version, keep and push the local one
        const cp = conflictName(path, this.label());
        if (!isCurrent()) return 'not-synced';
        await this.opts.vault.writeBinary(cp, buffer);
        this.opts.onConflict?.(path, cp);
        if (!isCurrent()) return 'not-synced';
        const up = await drive.updateBinary(driveId, local, entry.mimeType);
        if (!isCurrent()) return 'not-synced';
        if (up.headRevisionId) await this.opts.index.setRevision(path, up.headRevisionId);
        if (!isCurrent()) return 'not-synced';
        await this.opts.index.setMd5(path, up.md5Checksum ?? lm);
        return 'conflict';
      }

      const rc = await drive.readText(driveId);
      // Compare against the latest local content, not a snapshot from before the download.
      if (!isCurrent()) return 'not-synced';
      const local = await this.opts.vault.readText(path);
      if (!isCurrent()) return 'not-synced';
      const lh = hashContent(local);
      const rh = hashContent(rc);
      if (rh === lh || rh === entry.syncedHash) {
        // Same content on both sides, or remote unchanged (only the revision moved):
        // record the revision without rewriting the open file. Any local edit
        // will go out through the normal push.
        if (!isCurrent()) return 'not-synced';
        await this.opts.index.setRevision(path, remote.headRevisionId);
        if (!isCurrent()) return 'not-synced';
        if (rh === lh) await this.opts.index.setSyncedHash(path, lh);
        return 'up-to-date';
      }
      if (lh === entry.syncedHash) {
        // no local edit → take the remote
        if (!isCurrent()) return 'not-synced';
        await this.opts.vault.writeText(path, rc);
        if (!isCurrent()) return 'not-synced';
        await this.opts.index.setSyncedHash(path, rh);
        if (!isCurrent()) return 'not-synced';
        await this.opts.index.setRevision(path, remote.headRevisionId);
        return 'pulled';
      }
      // both really changed → conflict copy of the remote, keep the local AND push it
      const cp = conflictName(path, this.label());
      if (!isCurrent()) return 'not-synced';
      await this.opts.vault.writeText(cp, rc);
      this.opts.onConflict?.(path, cp);
      if (!isCurrent()) return 'not-synced';
      const newRev = await drive.updateText(driveId, local);
      if (!isCurrent()) return 'not-synced';
      if (newRev) await this.opts.index.setRevision(path, newRev);
      if (!isCurrent()) return 'not-synced';
      await this.opts.index.setSyncedHash(path, hashContent(local));
      return 'conflict';
    } finally {
      this.opts.onStatus?.('ok'); // never a stuck spinner after an error
    }
  }

  /** Refreshes every synced file. `skip`: paths already done by an interrupted pass.
   *  A lost connection stops the pass (thrown): the caller pauses and resumes it. */
  async refreshAllSynced(opts: {
    skip?: ReadonlySet<string>;
    onDone?: (path: string) => void;
    onProgress?: (done: number, total: number, current?: string) => void;
    onIssue?: (path: string, reason: string) => void;
  } = {}): Promise<{ pulled: number; conflicts: number; failed: number }> {
    let pulled = 0;
    let conflicts = 0;
    let failed = 0;
    const all = this.opts.state.allSynced();
    for (const [k, p] of all.entries()) {
      opts.onProgress?.(k, all.length, p);
      if (opts.skip?.has(p)) continue;
      try {
        const r = await this.refreshFile(p);
        if (r === 'pulled') pulled++;
        else if (r === 'conflict') conflicts++;
        opts.onDone?.(p);
      } catch (e) {
        if (isNetworkError(e)) throw e;
        console.error('[gdrive-fod] refresh skipped', p, e); // one failing file does not stop the others
        opts.onIssue?.(p, errorText(e));
        failed++;
      }
    }
    opts.onProgress?.(all.length, all.length);
    return { pulled, conflicts, failed };
  }
}
