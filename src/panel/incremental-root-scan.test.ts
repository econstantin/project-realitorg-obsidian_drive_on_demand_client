import { describe, expect, it, vi } from 'vitest';
import { IncrementalRootScan } from './incremental-root-scan';
import { NetworkError } from '../util/network-error';
import { SyncScheduler } from './sync-scheduler';
import { SyncStatusStore } from './sync-status';
import { CancelToken } from '../util/cancel-token';
import type { RemoteScanContext } from './remote-change-sync';

function setup() {
  let root = { id: 'initial' };
  let now = 0;
  const changes = vi.fn(async (context: RemoteScanContext) => {
    if (context.inventoryDue) await context.discover(undefined, false);
  });
  const discover = vi.fn(async (_reason: string, _token: CancelToken) => {});
  const sweepLocal = vi.fn(async () => {});
  const scan = new IncrementalRootScan({ root: () => root, changes, discover, sweepLocal, now: () => now });
  return { scan, discover, sweepLocal, changes, time: (value: number) => { now = value; },
    changeRoot: () => { root = { id: 'next' }; } };
}

describe('incremental root reconciliation', () => {
  it('inventories on startup, hourly verification, root change and an explicit manual check', async () => {
    const f = setup();
    await f.scan.scan();
    await f.scan.scan();
    f.time(3_599_999); await f.scan.scan();
    expect(f.sweepLocal).toHaveBeenCalledTimes(3);
    f.time(3_600_000); await f.scan.scan();
    f.changeRoot(); await f.scan.scan();
    await f.scan.manual(new CancelToken());
    expect(f.discover.mock.calls.map(([reason]) => reason)).toEqual(['startup', 'scheduled', 'rootChanged', 'manual']);
  });

  it('replays the current phase and keeps reporting when startup joins a manual scan', async () => {
    const f = setup();
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    f.changes.mockImplementationOnce(async context => {
      context.onProgress?.({ stage: 'changesPage', page: 2 });
      await waiting;
      context.onProgress?.({ stage: 'changesPage', page: 3 });
    });
    const repair = f.scan.manual(new CancelToken());
    const report = vi.fn();
    const startup = f.scan.scan(report);

    expect(report.mock.calls).toEqual([[{ stage: 'changesPage', page: 2 }]]);
    resume();
    await Promise.all([repair, startup]);
    expect(report.mock.calls).toEqual([
      [{ stage: 'changesPage', page: 2 }], [{ stage: 'changesPage', page: 3 }], [{ stage: 'localSweep', done: 0 }],
    ]);
    await f.scan.scan();
    expect(report).toHaveBeenCalledTimes(3);
    expect(f.changes).toHaveBeenCalledTimes(2);
  });

  it('backs off an incomplete inventory and does not allow local uploads until it succeeds', async () => {
    const f = setup();
    f.discover.mockRejectedValueOnce(new Error('ambiguous listing'));
    await expect(f.scan.scan()).rejects.toThrow('ambiguous listing');
    f.time(15_000); await expect(f.scan.scan()).rejects.toThrow('ambiguous listing');
    expect(f.sweepLocal).not.toHaveBeenCalled();
    expect(f.discover).toHaveBeenCalledTimes(1);
    f.time(30_000); await f.scan.scan();
    expect(f.discover.mock.calls.map(([reason]) => reason)).toEqual(['startup', 'retry']);
    expect(f.scan.pendingIssue()).toBeUndefined();
    await f.scan.scan(); expect(f.sweepLocal).toHaveBeenCalledTimes(2);
  });

  it('backs off network failure while preserving the previous validated inventory', async () => {
    const f = setup();
    await f.scan.scan();
    f.changes.mockRejectedValueOnce(new NetworkError('connection lost'));
    await expect(f.scan.scan()).rejects.toThrow('connection lost');
    expect(f.sweepLocal).toHaveBeenCalledTimes(1);
    f.time(30_000); await f.scan.scan();
    expect(f.discover).toHaveBeenCalledTimes(1);
    expect(f.sweepLocal).toHaveBeenCalledTimes(2);
  });

  it('keeps a failed local sweep visible on intervening ticks and retries only the sweep', async () => {
    const f = setup();
    f.sweepLocal.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('local upload failed'));
    const status = new SyncStatusStore();
    const scheduler = new SyncScheduler({
      pull: { refreshFile: async () => {} }, push: { flushPending: async () => {} },
      getOpenPaths: () => [], isSynced: () => false, isOnline: () => true,
      fullScan: () => f.scan.scan(), fullScanEvery: 3,
      onTick: error => {
        const issue = error ?? f.scan.pendingIssue();
        status.update({ error: issue instanceof Error ? issue.message : undefined });
      },
    });
    await scheduler.tick(); await scheduler.tick(); await scheduler.tick();
    await scheduler.tick(); // local-only sweep fails
    expect(status.get().error).toBe('local upload failed');
    await scheduler.tick(); // no change poll scheduled
    expect(status.get().error).toBe('local upload failed');
    f.time(30_000); await scheduler.tick(true); // same entry point as foreground resume
    expect(status.get().error).toBeUndefined();
    expect(f.discover).toHaveBeenCalledTimes(1);
  });

  it('coalesces polls and an explicit check while the inventory is in progress', async () => {
    const f = setup();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { started = resolve; });
    f.discover.mockImplementationOnce(async () => { started(); await gate; });
    const initial = f.scan.scan();
    await reached;
    const overlap = [f.scan.scan(), f.scan.scan(), f.scan.manual(new CancelToken())];
    release();
    await Promise.all([initial, ...overlap]);
    expect(f.discover).toHaveBeenCalledTimes(1);
  });
  it('does not report success for a cancelled manual caller sharing a background inventory', async () => {
    const f = setup();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { started = resolve; });
    f.discover.mockImplementationOnce(async () => { started(); await gate; });
    const automatic = f.scan.scan();
    await reached;
    const token = new CancelToken();
    const manual = expect(f.scan.manual(token)).rejects.toThrow('Cancelled');
    token.cancel();
    release();
    await Promise.all([automatic, manual]);
    expect(f.discover).toHaveBeenCalledTimes(1);
  });

});
