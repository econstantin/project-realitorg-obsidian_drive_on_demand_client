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
  /** Full scan (renames/moves/content of ALL synchronized files),
   *  run periodically — every `fullScanEvery` iterations. */
  fullScan?: () => Promise<void>;
  fullScanEvery?: number;
  onError?: (err: unknown) => void;
  /** End of a tick: succeeded (`err` absent) or failed. */
  onTick?: (err?: unknown) => void;
}

/** TARGETED periodic synchronization:
 *  - local → Drive: resends pending local changes (outbox, offline resilience).
 *  - Drive → local: refreshes ONLY the currently open (and synchronized) notes,
 *    so that a displayed note reflects an edit made elsewhere — without scanning everything else.
 *  Other notes are refreshed when opened (pull-on-open). Paused while offline. */
export class SyncScheduler {
  private running = false;
  private ticks = 0;
  private timer?: number;
  /** Forced tick requested while another one was running or while offline: done at the next one. */
  private forcePending = false;

  constructor(private opts: SyncSchedulerOptions) {}

  /** `forceFullScan`: full scan right away (return to the app), without waiting
   *  for its turn. */
  async tick(forceFullScan = false): Promise<void> {
    if (forceFullScan) this.forcePending = true;
    if (this.running || !this.opts.isOnline()) return;
    this.running = true;
    const force = this.forcePending;
    this.forcePending = false;
    let failure: unknown;
    try {
      this.ticks++;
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
      // full scan: from the 1st tick (establishes the reference point), then periodically
      const every = this.opts.fullScanEvery ?? 12;
      if (this.opts.fullScan && (force || this.ticks === 1 || this.ticks % every === 0)) {
        await this.opts.fullScan();
      }
    } catch (e) {
      failure = e;
      this.opts.onError?.(e); // e.g. going offline mid-tick — the next tick retries
    } finally {
      this.running = false;
      this.opts.onTick?.(failure);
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
