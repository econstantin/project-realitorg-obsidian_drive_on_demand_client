import { CancelToken, CancelledError } from '../util/cancel-token';
import { LocalSyncError } from '../util/local-sync-error';
import { errorText } from '../util/error-text';
import type { DiscoveryObserver, DiscoveryOptions, DiscoveryProgress } from './folder-root-sync';
import type { RemoteScanContext, RemoteScanProgress } from './remote-change-sync';

const DEFAULT_RECONCILE_MS = 3_600_000;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 300_000;

export type DiscoveryReason = 'startup' | 'rootChanged' | 'driveChanged' | 'scheduled' | 'recovery' | 'retry' | 'manual';

export type ScanProgress = RemoteScanProgress
  | { stage: 'inventory'; reason?: DiscoveryReason; full?: boolean }
  | { stage: 'localSweep'; done: number; current?: string };
type ReportProgress = (progress: ScanProgress) => void;

interface ScanRun<T> {
  root: T;
  token: CancelToken;
  inventory: boolean;
  progress?: ScanProgress;
  recovery?: Extract<ScanProgress, { stage: 'newCursor' }>;
  inventoryProgress?: Extract<ScanProgress, { stage: 'inventory' }>;
  checkpointProgress?: { stage: 'saveCursor' };
  observers: Set<ReportProgress>;
  discoveryObservers: Set<DiscoveryObserver>;
  discovery?: { cancel: CancelToken; reason: DiscoveryReason; progress?: DiscoveryProgress };
  requests: Map<symbol | undefined, Extract<ScanProgress, { stage: 'request' }>>;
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

  manual(cancel: CancelToken, onProgress?: ReportProgress, discoveryObserver?: DiscoveryObserver): Promise<void> {
    const run = this.active;
    if (run?.root === this.options.root()) {
      // Join an inventory already in progress. If a clean poll is running,
      // defer the explicit manual check until that poll has completed.
      if (run.inventory) return this.start(undefined, onProgress, discoveryObserver).then(() => cancel.throwIfCancelled());
      return run.promise.catch(() => undefined).then(() => this.manual(cancel, onProgress, discoveryObserver));
    }
    return this.start(cancel, onProgress, discoveryObserver);
  }

  private start(manual?: CancelToken, onProgress?: ReportProgress, discoveryObserver?: DiscoveryObserver): Promise<void> {
    const root = this.options.root();
    if (!root) return Promise.resolve();
    const active = this.active;
    if (active?.root === root) {
      if (onProgress && !active.observers.has(onProgress)) {
        active.observers.add(onProgress);
        if (active.recovery) onProgress(active.recovery);
        if (active.inventoryProgress) onProgress(active.inventoryProgress);
        if (active.checkpointProgress) onProgress(active.checkpointProgress);
        if (active.progress) onProgress(active.progress);
      }
      if (discoveryObserver && !active.discoveryObservers.has(discoveryObserver)) {
        active.discoveryObservers.add(discoveryObserver);
        if (active.discovery) {
          discoveryObserver.onStart?.(active.discovery.cancel, active.discovery.reason);
          if (active.discovery.progress) discoveryObserver.onProgress?.(active.discovery.progress);
        }
      }
      if (onProgress) for (const request of active.requests.values()) onProgress(request);
      return active.promise;
    }
    const run: ScanRun<T> = {
      root, token: manual ?? new CancelToken(), inventory: false, observers: new Set(), discoveryObservers: new Set(discoveryObserver ? [discoveryObserver] : []), requests: new Map(), promise: Promise.resolve(),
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
      if (progress.stage === 'request') {
        if (progress.request.phase === 'response' || progress.request.phase === 'failed') run.requests.delete(progress.request.id);
        else run.requests.set(progress.request.id, progress);
      } else {
        run.progress = progress;
        if (progress.stage === 'newCursor') {
          run.recovery = progress;
          run.inventory = true; // Recovery can be joined before discovery begins.
        }
        if (progress.stage === 'inventory') run.inventoryProgress = progress;
        // Catch-up pages/items replace the latest stage, but late subscribers
        // still need this milestone to reconstruct the current recovery phase.
        if (progress.stage === 'saveCursor') run.checkpointProgress = { stage: 'saveCursor' };
        // Verification hooks can temporarily replace folder progress. Do not
        // replay an older folder counter over the current metadata check.
        if (run.discovery) run.discovery.progress = undefined;
      }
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
          const scanReason = recovery ? 'recovery' : targets ? 'driveChanged' : reason ?? 'driveChanged';
          onProgress({ stage: 'inventory', reason: scanReason, full: !targets });
          // Capture discovery even before an Activity subscriber exists. Card
          // ownership stays with whichever operation started this discovery.
          const observer: DiscoveryObserver = {
            onStart: (cancel, reason) => {
              run.discovery = { cancel, reason };
              for (const observer of run.discoveryObservers) observer.onStart?.(cancel, reason);
            },
            onProgress: progress => {
              if (run.discovery) run.discovery.progress = progress;
              for (const observer of run.discoveryObservers) observer.onProgress?.(progress);
            },
            onRequest: request => onProgress({ stage: 'request', request }),
            onFinish: (error, progress) => {
              for (const observer of run.discoveryObservers) observer.onFinish?.(error, progress);
              run.discovery = undefined;
            },
          };
          await this.options.discover(scanReason, token, {
            ...hooks, targets, deferLocalSweep: true,
            ...(run.discoveryObservers.size ? { observer } : { listener: observer }),
          });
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
