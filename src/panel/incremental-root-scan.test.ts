import { describe, expect, it, vi } from 'vitest';
import { IncrementalRootScan } from './incremental-root-scan';
import { NetworkError } from '../util/network-error';
import { SyncScheduler } from './sync-scheduler';
import { SyncStatusStore } from './sync-status';
import { CancelledError } from '../util/cancel-token';

describe('incremental root reconciliation', () => {
  it('scans on startup and changes, sweeps locally on clean polls, and periodically reconciles', async () => {
    const root = { id: 'root' }; let now = 0;
    const changes = vi.fn().mockResolvedValue(false);
    const discover = vi.fn(async () => {}); const sweepLocal = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes, discover, sweepLocal, now: () => now, reconcileMs: 100 });
    await scan.scan(); await scan.scan();
    expect(discover).toHaveBeenCalledTimes(1); expect(sweepLocal).toHaveBeenCalledTimes(1);
    expect(discover).toHaveBeenLastCalledWith('startup');
    changes.mockResolvedValueOnce(true); await scan.scan(); expect(discover).toHaveBeenCalledTimes(2);
    expect(discover).toHaveBeenLastCalledWith('driveChanged');
    now = 100; await scan.scan(); expect(discover).toHaveBeenCalledTimes(3);
    expect(discover).toHaveBeenLastCalledWith('scheduled');
    const restarted = new IncrementalRootScan({ root: () => root, changes, discover, sweepLocal });
    await restarted.scan(); expect(discover).toHaveBeenCalledTimes(4);
    expect(discover).toHaveBeenLastCalledWith('startup');
  });

  it('does not repeat an unchanged full inventory until the hourly verification window', async () => {
    const root = { id: 'root' }; let now = 0;
    const discover = vi.fn(async () => {}); const sweepLocal = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes: async () => false,
      discover, sweepLocal, now: () => now });
    await scan.scan();
    now = 3_599_999; await scan.scan();
    expect(discover).toHaveBeenCalledTimes(1);
    expect(sweepLocal).toHaveBeenCalledTimes(1);
    now = 3_600_000; await scan.scan();
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('retries incomplete inventories before allowing local uploads', async () => {
    const root = { id: 'root' }; const changes = vi.fn().mockResolvedValue(false);
    const discover = vi.fn().mockRejectedValueOnce(new Error('ambiguous listing')).mockResolvedValue(undefined);
    const sweepLocal = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes, discover, sweepLocal });
    await expect(scan.scan()).rejects.toThrow('ambiguous listing');
    expect(sweepLocal).not.toHaveBeenCalled();
    await scan.scan(); expect(discover).toHaveBeenCalledTimes(2);
    expect(discover).toHaveBeenLastCalledWith('retry');
    await scan.scan(); expect(sweepLocal).toHaveBeenCalledTimes(1);
    scan.invalidate(); await scan.scan(); expect(discover).toHaveBeenCalledTimes(3);
    expect(discover).toHaveBeenLastCalledWith('retry');
  });

  it('retries discovery after a change was acknowledged but its inventory failed', async () => {
    const root = { id: 'root' }; const changes = vi.fn().mockResolvedValue(false);
    const discover = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('listing failed')).mockResolvedValue(undefined);
    const sweepLocal = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes, discover, sweepLocal });
    await scan.scan();
    changes.mockResolvedValueOnce(true);
    await expect(scan.scan()).rejects.toThrow('listing failed');
    await scan.scan();
    expect(discover).toHaveBeenCalledTimes(3);
    expect(sweepLocal).not.toHaveBeenCalled();
  });

  it('does not sweep or trust the old inventory after a network failure', async () => {
    const root = { id: 'root' }; const changes = vi.fn().mockResolvedValue(false);
    const discover = vi.fn(async () => {}); const sweepLocal = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes, discover, sweepLocal });
    await scan.scan();
    changes.mockRejectedValueOnce(new NetworkError('connection lost'));
    await expect(scan.scan()).rejects.toThrow('connection lost');
    expect(sweepLocal).not.toHaveBeenCalled();
    await scan.scan(); expect(discover).toHaveBeenCalledTimes(2);
  });

  it('retains a sweep issue through a failed reconciliation and clears it on success', async () => {
    const root = { id: 'root' }; const failure = new Error('local upload failed');
    const discover = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('listing failed')).mockResolvedValue(undefined);
    const scan = new IncrementalRootScan({ root: () => root, changes: async () => false, discover,
      sweepLocal: async () => { throw failure; } });
    await scan.scan();
    await expect(scan.scan()).rejects.toThrow('local upload failed');
    await expect(scan.scan()).rejects.toThrow('listing failed');
    expect(scan.pendingIssue()).toBe(failure);
    await scan.scan();
    expect(scan.pendingIssue()).toBeUndefined();
  });

  it('clears a sweep issue when an independently requested full discovery succeeds', async () => {
    const root = { id: 'root' };
    const scan = new IncrementalRootScan({ root: () => root, changes: async () => false, discover: async () => {},
      sweepLocal: async () => { throw new Error('local upload failed'); } });
    await scan.scan(); await expect(scan.scan()).rejects.toThrow('local upload failed');
    expect(scan.pendingIssue()?.message).toBe('local upload failed');
    scan.discoverySucceeded();
    expect(scan.pendingIssue()).toBeUndefined();
  });

  it('does not retain a cancelled local sweep as a failed upload', async () => {
    const root = { id: 'root' }; const discover = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes: async () => false, discover,
      sweepLocal: async () => { throw new CancelledError(); } });
    await scan.scan();
    await expect(scan.scan()).rejects.toBeInstanceOf(CancelledError);
    expect(scan.pendingIssue()).toBeUndefined();
    await scan.scan(); expect(discover).toHaveBeenCalledTimes(2);
  });

  it('keeps a local sweep failure visible across ordinary ticks until reconciliation succeeds', async () => {
    const root = { id: 'root' }; const failure = new Error('local upload failed');
    const changes = vi.fn().mockResolvedValue(false);
    const discover = vi.fn(async () => {});
    const sweepLocal = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
    const scan = new IncrementalRootScan({ root: () => root, changes, discover, sweepLocal });
    const status = new SyncStatusStore();
    const scheduler = new SyncScheduler({
      pull: { refreshFile: async () => {} }, push: { flushPending: async () => {} },
      getOpenPaths: () => [], isSynced: () => false, isOnline: () => true,
      fullScan: () => scan.scan(), fullScanEvery: 3,
      onTick: error => {
        const issue = error ?? scan.pendingIssue();
        status.update({ error: issue instanceof Error ? issue.message : undefined });
      },
    });
    await scheduler.tick(); await scheduler.tick(); await scheduler.tick();
    await scheduler.tick(); // local-only sweep fails
    expect(status.get().error).toBe('local upload failed');
    await scheduler.tick(); // ordinary tick does not retry the scan
    expect(status.get().error).toBe('local upload failed');
    await scheduler.tick(); await scheduler.tick(); // next scan reconciles successfully
    expect(status.get().error).toBeUndefined();
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('reconciles a new root and retains a failed changes scan as an issue', async () => {
    let root = { id: 'one' }; const changes = vi.fn().mockResolvedValue(false);
    const discover = vi.fn(async () => {}); const sweepLocal = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes, discover, sweepLocal });
    await scan.scan(); root = { id: 'two' }; await scan.scan();
    expect(discover).toHaveBeenCalledTimes(2);
    expect(discover).toHaveBeenLastCalledWith('rootChanged');
    changes.mockRejectedValueOnce(new Error('invalid cursor'));
    await expect(scan.scan()).rejects.toThrow('invalid cursor');
    expect(discover).toHaveBeenCalledTimes(3);
    expect(discover).toHaveBeenLastCalledWith('recovery');
    await scan.scan(); expect(discover).toHaveBeenCalledTimes(4);
    expect(discover).toHaveBeenLastCalledWith('retry');
    expect(sweepLocal).not.toHaveBeenCalled();
  });

  it('labels a first scan after selecting a root as a new folder', async () => {
    let root: { id: string } | null = null;
    const discover = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes: async () => false, discover, sweepLocal: async () => {} });
    root = { id: 'selected' };
    await scan.scan();
    expect(discover).toHaveBeenCalledWith('rootChanged');
  });
});
