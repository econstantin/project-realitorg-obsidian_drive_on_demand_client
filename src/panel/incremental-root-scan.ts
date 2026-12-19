import { CancelToken, CancelledError } from '../util/cancel-token';
import { LocalSyncError } from '../util/local-sync-error';
import { errorText } from '../util/error-text';
import type { DiscoveryObserver, DiscoveryOptions } from './folder-root-sync';
import type { RemoteScanContext, RemoteScanProgress } from './remote-change-sync';

const DEFAULT_RECONCILE_MS = 3_600_000;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 300_000;

export type DiscoveryReason = 'startup' | 'rootChanged' | 'driveChanged' | 'scheduled' | 'recovery' | 'retry' | 'manual';

export type ScanProgress = RemoteScanProgress
  | { stage: 'inventory' }
  | { stage: 'localSweep'; done: number; current?: string };
type ReportProgress = (progress: ScanProgress) => void;

interface ScanRun<T> {
  root: T;
  token: CancelToken;
  inventory: boolean;
  progress?: ScanProgress;
  observers: Set<ReportProgress>;
  discoveryObserver?: DiscoveryObserver;
  promise: Promise<void>;
}

/** One inventory coordinator per device. Polls use the account change feed,
 * and only a completed full inventory resets the periodic verification clock. */
export class IncrementalRootScan<T extends object> {
  private verified?: T;
  private verifiedAt = 0;
  private lastRoot?: T;
  private initialRoot: T | null;
  private active?: ScanRun<T>;
  private failure?: { error: Error; retryAt: number; delay: number };

  constructor(private options: {
    root: () => T | null;
    changes: (context: RemoteScanContext) => Promise<void>;
    discover: (reason: DiscoveryReason, token: CancelToken, options: DiscoveryOptions) => Promise<void>;
    sweepLocal: (valid: () => boolean, onItem?: (path: string) => void) => Promise<void>;
    /** Last completed inventory for the initial root, restored with its cursor. */
    verifiedAt?: number;
    now?: () => number;
    reconcileMs?: number;
  }) {
    this.initialRoot = options.root();
    if (this.initialRoot && options.verifiedAt !== undefined) {
      this.lastRoot = this.initialRoot;
      this.verified = this.initialRoot;
      this.verifiedAt = options.verifiedAt;
    }
  }

  pendingIssue(): Error | undefined { return this.failure?.error; }

  isBackingOff(): boolean {
    return this.failure !== undefined && this.lastRoot === this.options.root()
      && (this.options.now?.() ?? Date.now()) < this.failure.retryAt;
  }

  scan(onProgress?: ReportProgress, discoveryObserver?: DiscoveryObserver): Promise<void> {
    return this.start(undefined, onProgress, discoveryObserver);
  }

  retryNow(): void {
    if (this.failure) this.failure.retryAt = 0;
  }

  manual(cancel: CancelToken): Promise<void> {
    const run = this.active;
    if (run?.root === this.options.root()) {
      // Join an inventory already in progress. If a clean poll is running,
      // defer the explicit manual check until that poll has completed.
      if (run.inventory) return run.promise.then(() => cancel.throwIfCancelled());
      return run.promise.catch(() => undefined).then(() => this.manual(cancel));
    }
    return this.start(cancel);
  }

  private start(manual?: CancelToken, onProgress?: ReportProgress, discoveryObserver?: DiscoveryObserver): Promise<void> {
    const root = this.options.root();
    if (!root) return Promise.resolve();
    const active = this.active;
    if (active?.root === root) {
      if (onProgress && !active.observers.has(onProgress)) {
        active.observers.add(onProgress);
        if (active.progress) onProgress(active.progress);
      }
      return active.promise;
    }
    const run: ScanRun<T> = {
      root, token: manual ?? new CancelToken(), inventory: false, observers: new Set(), discoveryObserver, promise: Promise.resolve(),
    };
    if (onProgress) run.observers.add(onProgress);
    run.promise = active?.promise.catch(() => undefined).then(() => this.apply(run, Boolean(manual)))
      ?? this.apply(run, Boolean(manual));
    this.active = run;
    void run.promise.finally(() => { if (this.active === run) this.active = undefined; }).catch(() => undefined);
    return run.promise;
  }

  private async apply(run: ScanRun<T>, manual: boolean): Promise<void> {
    const { root, token } = run;
    const onProgress: ReportProgress = progress => {
      run.progress = progress;
      for (const observer of run.observers) observer(progress);
    };
    const now = () => this.options.now?.() ?? Date.now();
    const valid = () => !token.isCancelled && this.options.root() === root;
    if (!valid()) throw new CancelledError();
    const newRoot = this.lastRoot !== root;
    if (newRoot) this.failure = undefined;
    if (!manual && this.failure && this.isBackingOff()) throw this.failure.error;
    const due = now() < this.verifiedAt || now() - this.verifiedAt >= (this.options.reconcileMs ?? DEFAULT_RECONCILE_MS);
    const reason: DiscoveryReason | undefined = manual ? 'manual'
      : newRoot ? !this.lastRoot && this.initialRoot === root ? 'startup' : 'rootChanged'
      : this.verified !== root ? 'retry' : due ? 'scheduled' : undefined;
    this.lastRoot = root;
    run.inventory = reason !== undefined;
    try {
      await this.options.changes({
        valid, inventoryDue: run.inventory, onProgress,
        discover: async (targets, recovery, hooks) => {
          if (!valid()) throw new CancelledError();
          if (!targets) { run.inventory = true; this.verified = undefined; }
          onProgress({ stage: 'inventory' });
          await this.options.discover(recovery ? 'recovery' : targets ? 'driveChanged' : reason ?? 'driveChanged', token,
            { ...hooks, targets, deferLocalSweep: true, observer: run.discoveryObserver });
          if (!valid()) throw new CancelledError();
          if (!targets) {
            this.verified = root;
            this.verifiedAt = now();
          }
        },
      });
      if (!valid()) throw new CancelledError();
      onProgress({ stage: 'localSweep', done: 0 });
      let examined = 0;
      let nextUpdate = 0;
      await this.options.sweepLocal(valid, current => {
        const done = examined++;
        const time = performance.now();
        if (time < nextUpdate) return;
        nextUpdate = time + 250;
        onProgress({ stage: 'localSweep', done, current });
      });
      if (examined) onProgress({ stage: 'localSweep', done: examined });
      this.failure = undefined;
    } catch (error) {
      if (!valid()) throw new CancelledError();
      const delay = Math.min(MAX_RETRY_MS, this.failure ? this.failure.delay * 2 : FIRST_RETRY_MS);
      const issue = error instanceof Error ? error : new LocalSyncError(errorText(error));
      this.failure = { error: issue, delay, retryAt: now() + delay };
      throw issue;
    }
  }
}
