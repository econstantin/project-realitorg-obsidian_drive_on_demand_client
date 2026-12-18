import { isNetworkError } from '../util/network-error';
import { LocalSyncError } from '../util/local-sync-error';
import { errorText } from '../util/error-text';

/** A successful inventory is valid only for this root and this process. Changes,
 * failures, restarts and periodic reconciliation all require a new inventory. */
export class IncrementalRootScan<T extends object> {
  private verified: T | null = null;
  private verifiedAt = 0;
  private generation = 0;
  constructor(private options: {
    root: () => T | null;
    changes: () => Promise<boolean>;
    discover: () => Promise<void>;
    sweepLocal: (valid: () => boolean) => Promise<void>;
    now?: () => number;
    reconcileMs?: number;
  }) {}

  invalidate(): void { this.verified = null; this.generation++; }

  async scan(): Promise<void> {
    const root = this.options.root();
    if (!root) { this.verified = null; return; }
    let changed = true;
    let issue: Error | undefined;
    try { changed = await this.options.changes(); }
    catch (error) {
      this.verified = null;
      if (isNetworkError(error)) throw error;
      issue = error instanceof Error ? error : new LocalSyncError(errorText(error));
    }
    const now = this.options.now?.() ?? Date.now();
    if (issue || changed || this.verified !== root || (now < this.verifiedAt || now - this.verifiedAt >= (this.options.reconcileMs ?? 300_000))) {
      this.verified = null;
      await this.options.discover();
      if (!issue && this.options.root() === root) {
        this.verified = root;
        this.verifiedAt = this.options.now?.() ?? Date.now();
      }
    } else {
      const generation = this.generation;
      try { await this.options.sweepLocal(() => this.generation === generation && this.verified === root && this.options.root() === root); }
      catch (error) { this.verified = null; throw error; }
    }
    if (issue) throw issue;
  }
}
