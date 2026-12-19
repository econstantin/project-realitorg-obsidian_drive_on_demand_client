export const DEFAULT_DRIVE_POLL_SECONDS = 15;
export const DRIVE_POLL_SECONDS: readonly number[] = [10, 15, 30, 60, 120, 300];

export function normalizeDrivePollSeconds(value: unknown): number {
  return typeof value === 'number' && DRIVE_POLL_SECONDS.includes(value) ? value : DEFAULT_DRIVE_POLL_SECONDS;
}

// Narrow interfaces (testability) — structurally satisfied by PullManager/PushManager.
interface SchedulerPull {
  refreshFile(path: string): Promise<unknown>;
}
interface SchedulerPush {
  flushPending(): Promise<void>;
  /** Sends the local changes that no event reported. */
  pushDirty?(): Promise<void>;
}

export interface SyncSchedulerOptions {
  flushDeletes?: () => Promise<void>;
  pull: SchedulerPull;
  push: SchedulerPush;
  /** Paths of the notes currently OPEN in the workspace (already NFC-normalized). */
  getOpenPaths: () => string[];
  /** True if the path is a synchronized note (otherwise nothing to pull). */
  isSynced: (path: string) => boolean;
  isOnline: () => boolean;
  intervalMs?: number;
  /** Drive change check, run every `fullScanEvery` iterations. The inventory
   * coordinator decides whether the check requires any discovery. */
  fullScan?: () => Promise<void>;
  fullScanEvery?: number | (() => number);
  onError?: (err: unknown) => void;
  onTickStart?: () => void;
  /** End of a tick. Targeted work can succeed without checking Drive changes. */
  onTick?: (err: unknown, driveChecked: boolean) => void;
}

/** TARGETED periodic synchronization:
 *  - local → Drive: resends pending local changes (outbox, offline resilience).
 *  - Drive → local: refreshes ONLY the currently open (and synchronized) notes,
 *    so that a displayed note reflects an edit made elsewhere — without scanning everything else.
 *  Other notes are refreshed when opened (pull-on-open). Paused while offline. */
export class SyncScheduler {
  private running = false;
  private idleWaiters = new Set<() => void>();
  private ticks = 0;
  private ticksSinceScan = 0;
  private timer?: number;
  /** Forced tick requested while another one was running or while offline: done at the next one. */
  private forcePending = false;

  constructor(private opts: SyncSchedulerOptions) {}

  /** Root transitions must wait for an already-running tick, not merely stop new ticks. */
  whenIdle(): Promise<void> {
    if (!this.running) return Promise.resolve();
    return new Promise(resolve => { this.idleWaiters.add(resolve); });
  }

  /** A forced tick immediately checks for Drive changes on foreground resume. */
  async tick(forceFullScan = false): Promise<void> {
    if (forceFullScan) this.forcePending = true;
    if (this.running || !this.opts.isOnline()) return;
    this.running = true;
    const force = this.forcePending;
    this.forcePending = false;
    let failure: unknown;
    let driveChecked = false;
    try {
      this.opts.onTickStart?.();
      this.ticks++;
      this.ticksSinceScan++;
      await this.opts.flushDeletes?.();
      await this.opts.push.flushPending(); // local → Drive (offline catch-up)
      for (const path of this.opts.getOpenPaths()) {
        if (!this.opts.isSynced(path)) continue;
        try {
          await this.opts.pull.refreshFile(path);
        } catch (e) {
          failure = e;
          this.opts.onError?.(e); // a failing note blocks neither the others nor the scan
        }
      }
      // start and return to the app: catches up local changes that had no event
      if (force || this.ticks === 1) await this.opts.push.pushDirty?.();
      // Check for Drive changes on the first tick and at the configured interval.
      const every = typeof this.opts.fullScanEvery === 'function' ? this.opts.fullScanEvery() : this.opts.fullScanEvery ?? DEFAULT_DRIVE_POLL_SECONDS / 5;
      if (this.opts.fullScan && (force || this.ticks === 1 || this.ticksSinceScan >= every)) {
        this.ticksSinceScan = 0;
        await this.opts.fullScan();
        driveChecked = true;
      }
    } catch (e) {
      failure = e;
      this.opts.onError?.(e); // e.g. going offline mid-tick — the next tick retries
    } finally {
      this.running = false;
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
      this.opts.onTick?.(failure, driveChecked);
    }
  }

  /** Starts the timer (+ an immediate tick). */
  start(): void {
    void this.tick();
    this.timer = window.setInterval(() => void this.tick(), this.opts.intervalMs ?? 5000);
  }

  dispose(): void {
    if (this.timer) window.clearInterval(this.timer);
    this.timer = undefined;
  }
}
