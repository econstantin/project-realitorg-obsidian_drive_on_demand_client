import { isNetworkError } from '../util/network-error';
import { LocalSyncError } from '../util/local-sync-error';
import { errorText } from '../util/error-text';
import { isCancelledError } from '../util/cancel-token';

const DEFAULT_RECONCILE_MS = 3_600_000;

export type DiscoveryReason = 'startup' | 'rootChanged' | 'driveChanged' | 'scheduled' | 'recovery' | 'retry';

/** A successful inventory is valid only for this root and this process. Changes,
 * failures, restarts and periodic reconciliation all require a new inventory. */
export class IncrementalRootScan<T extends object> {
  private verified: T | null = null;
  private verifiedAt = 0;
  private attemptedRoot: T | null = null;
  private initialRoot: T | null;
  private generation = 0;
  private sweepIssue?: Error;
  constructor(private options: {
    root: () => T | null;
    /** Applies remote changes; true only if the root inventory may have changed. */
    changes: () => Promise<boolean>;
    discover: (reason: DiscoveryReason) => Promise<void>;
    sweepLocal: (valid: () => boolean) => Promise<void>;
    now?: () => number;
    reconcileMs?: number;
  }) { this.initialRoot = options.root(); }

  pendingIssue(): Error | undefined { return this.sweepIssue; }

  /** A successful full discovery includes the same local upload sweep. */
  discoverySucceeded(): void { this.sweepIssue = undefined; }

  invalidate(): void { this.verified = null; this.generation++; }

  async scan(): Promise<void> {
    const root = this.options.root();
    if (!root) { this.verified = null; this.attemptedRoot = null; return; }
    const wasVerified = this.verified === root;
    let changed = true;
    let issue: Error | undefined;
    try { changed = await this.options.changes(); }
    catch (error) {
      this.verified = null;
      if (isNetworkError(error)) throw error;
      issue = error instanceof Error ? error : new LocalSyncError(errorText(error));
    }
    const now = this.options.now?.() ?? Date.now();
    const due = now < this.verifiedAt || now - this.verifiedAt >= (this.options.reconcileMs ?? DEFAULT_RECONCILE_MS);
    if (issue || changed || this.verified !== root || due) {
      const reason: DiscoveryReason = this.attemptedRoot !== root
        ? this.attemptedRoot === null && this.initialRoot === root ? 'startup' : 'rootChanged'
        : !wasVerified ? 'retry' : issue ? 'recovery' : changed ? 'driveChanged' : 'scheduled';
      this.verified = null;
      this.attemptedRoot = root;
      await this.options.discover(reason);
      if (!issue && this.options.root() === root) {
        this.verified = root;
        this.discoverySucceeded();
        this.verifiedAt = this.options.now?.() ?? Date.now();
      }
    } else {
      const generation = this.generation;
      try { await this.options.sweepLocal(() => this.generation === generation && this.verified === root && this.options.root() === root); }
      catch (error) {
        this.verified = null;
        if (isCancelledError(error)) throw error;
        this.sweepIssue = error instanceof Error ? error : new LocalSyncError(errorText(error));
        throw this.sweepIssue;
      }
    }
    if (issue) throw issue;
  }
}
