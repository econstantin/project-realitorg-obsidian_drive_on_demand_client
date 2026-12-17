import { describe, it, expect, vi } from 'vitest';
import { SyncScheduler, type SyncSchedulerOptions } from './sync-scheduler';

function make(over: Partial<SyncSchedulerOptions> = {}) {
  const pull = { refreshFile: vi.fn(async () => 'pulled') };
  const push = { flushPending: vi.fn(async () => {}) };
  const opts: SyncSchedulerOptions = {
    pull, push,
    getOpenPaths: () => [],
    isSynced: () => true,
    isOnline: () => true,
    ...over,
  };
  return { scheduler: new SyncScheduler(opts), pull, push };
}

describe('SyncScheduler', () => {
  it('tick(true): full scan right away, out of its turn', async () => {
    const fullScan = vi.fn(async () => {});
    const { scheduler } = make({ fullScan, fullScanEvery: 12 });
    await scheduler.tick(); // 1st tick: reference scan
    await scheduler.tick(); // 2nd: not its turn
    expect(fullScan).toHaveBeenCalledTimes(1);
    await scheduler.tick(true);
    expect(fullScan).toHaveBeenCalledTimes(2);
  });

  it('offline: does nothing', async () => {
    const { scheduler, pull, push } = make({ isOnline: () => false, getOpenPaths: () => ['a.md'] });
    await scheduler.tick();
    expect(push.flushPending).not.toHaveBeenCalled();
    expect(pull.refreshFile).not.toHaveBeenCalled();
  });

  it('every tick resends the outbox (local → Drive)', async () => {
    const { scheduler, push } = make();
    await scheduler.tick();
    expect(push.flushPending).toHaveBeenCalledTimes(1);
  });

  it('refreshes ONLY the notes that are open AND synchronized', async () => {
    const synced = new Set(['open-sync.md', 'closed-sync.md']);
    const { scheduler, pull } = make({
      getOpenPaths: () => ['open-sync.md', 'open-nonsync.md'], // 2 open
      isSynced: (p) => synced.has(p),
    });
    await scheduler.tick();
    expect(pull.refreshFile).toHaveBeenCalledTimes(1); // only open-sync.md
    expect(pull.refreshFile).toHaveBeenCalledWith('open-sync.md');
    // 'open-nonsync.md' (open but not synchronized) and 'closed-sync.md' (synced but closed) ignored
  });

  it('two concurrent ticks: the second is ignored (no overlap)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { scheduler, push } = make();
    (push.flushPending as ReturnType<typeof vi.fn>).mockImplementation(async () => { await gate; });
    const t1 = scheduler.tick();
    const t2 = scheduler.tick();
    await t2;
    expect(push.flushPending).toHaveBeenCalledTimes(1);
    release();
    await t1;
  });

  it('an error mid-tick is caught (onError), does not break the timer', async () => {
    const errors: unknown[] = [];
    const { scheduler, push } = make({ onError: (e) => errors.push(e) });
    (push.flushPending as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('offline mid-tick'));
    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(errors.length).toBe(1);
  });

  it('forced tick requested during a running tick: done right after, not lost', async () => {
    let release!: () => void;
    const flushPending = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((r) => { release = r; }))
      .mockImplementation(async () => {});
    const pushDirty = vi.fn(async () => {});
    const fullScan = vi.fn(async () => {});
    const scheduler = new SyncScheduler({
      pull: { refreshFile: vi.fn() }, push: { flushPending, pushDirty },
      getOpenPaths: () => [], isSynced: () => true, isOnline: () => true, fullScan, fullScanEvery: 12,
    });
    const first = scheduler.tick();
    await Promise.resolve();
    await scheduler.tick(true); // ignored: a tick is running
    release();
    await first;
    expect(fullScan).toHaveBeenCalledTimes(1);
    await scheduler.tick(); // next ordinary tick: carries the pending force
    expect(fullScan).toHaveBeenCalledTimes(2);
    expect(pushDirty).toHaveBeenCalledTimes(2);
  });

  it('a failing open note blocks neither the others nor the scan', async () => {
    const fullScan = vi.fn(async () => {});
    const refreshFile = vi.fn()
      .mockImplementationOnce(async () => { throw new Error('Drive getRevision 404'); })
      .mockImplementation(async () => 'pulled');
    const scheduler = new SyncScheduler({
      pull: { refreshFile }, push: { flushPending: vi.fn(async () => {}) },
      getOpenPaths: () => ['mort.md', 'vivant.md'], isSynced: () => true, isOnline: () => true, fullScan,
    });
    await scheduler.tick();
    expect(refreshFile).toHaveBeenCalledWith('vivant.md');
    expect(fullScan).toHaveBeenCalledTimes(1);
  });
});

describe('working-folder transitions', () => {
  it('waits for an already-running full scan while new ticks are paused', async () => {
    let release!: () => void; let started!: () => void; let paused = false;
    const begun = new Promise<void>(resolve => { started = resolve; });
    const fullScan = vi.fn(async () => { started(); await new Promise<void>(resolve => { release = resolve; }); });
    const { scheduler } = make({ fullScan, isOnline: () => !paused });
    const tick = scheduler.tick(); await begun; paused = true;
    let idle = false; const drain = scheduler.whenIdle().then(() => { idle = true; });
    await scheduler.tick(true); await Promise.resolve();
    expect(idle).toBe(false); expect(fullScan).toHaveBeenCalledTimes(1);
    release(); await Promise.all([tick, drain]); expect(idle).toBe(true);
  });
});

describe('configurable Drive polling', () => {
  it('discovers Drive changes every 15 seconds by default while local work still runs every 5 seconds', async () => {
    vi.useFakeTimers();
    const fullScan = vi.fn(async () => {});
    const { scheduler, push } = make({ fullScan });
    try {
      scheduler.start(); await scheduler.whenIdle(); expect(fullScan).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(fullScan).toHaveBeenCalledTimes(1); expect(push.flushPending).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1); expect(fullScan).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(15_000); expect(fullScan).toHaveBeenCalledTimes(3);
    } finally { scheduler.dispose(); vi.useRealTimers(); }
  });
  it('uses changed intervals on the running scheduler without recreating its timer', async () => {
    vi.useFakeTimers(); let seconds = 15;
    const fullScan = vi.fn(async () => {});
    const { scheduler } = make({ fullScan, fullScanEvery: () => seconds / 5 });
    try {
      scheduler.start(); await scheduler.whenIdle();
      await vi.advanceTimersByTimeAsync(15_000); expect(fullScan).toHaveBeenCalledTimes(2);
      seconds = 30;
      await vi.advanceTimersByTimeAsync(29_999); expect(fullScan).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1); expect(fullScan).toHaveBeenCalledTimes(3);
      seconds = 10;
      await vi.advanceTimersByTimeAsync(9_999); expect(fullScan).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1); expect(fullScan).toHaveBeenCalledTimes(4);
    } finally { scheduler.dispose(); vi.useRealTimers(); }
  });
});
