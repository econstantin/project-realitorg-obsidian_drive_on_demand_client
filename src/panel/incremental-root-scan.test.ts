import { describe, expect, it, vi } from 'vitest';
import { IncrementalRootScan } from './incremental-root-scan';
import { NetworkError } from '../util/network-error';

describe('incremental root reconciliation', () => {
  it('scans on startup and changes, sweeps locally on clean polls, and periodically reconciles', async () => {
    const root = { id: 'root' }; let now = 0;
    const changes = vi.fn().mockResolvedValue(false);
    const discover = vi.fn(async () => {}); const sweepLocal = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes, discover, sweepLocal, now: () => now, reconcileMs: 100 });
    await scan.scan(); await scan.scan();
    expect(discover).toHaveBeenCalledTimes(1); expect(sweepLocal).toHaveBeenCalledTimes(1);
    changes.mockResolvedValueOnce(true); await scan.scan(); expect(discover).toHaveBeenCalledTimes(2);
    now = 100; await scan.scan(); expect(discover).toHaveBeenCalledTimes(3);
    const restarted = new IncrementalRootScan({ root: () => root, changes, discover, sweepLocal });
    await restarted.scan(); expect(discover).toHaveBeenCalledTimes(4);
  });

  it('retries incomplete inventories before allowing local uploads', async () => {
    const root = { id: 'root' }; const changes = vi.fn().mockResolvedValue(false);
    const discover = vi.fn().mockRejectedValueOnce(new Error('ambiguous listing')).mockResolvedValue(undefined);
    const sweepLocal = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes, discover, sweepLocal });
    await expect(scan.scan()).rejects.toThrow('ambiguous listing');
    expect(sweepLocal).not.toHaveBeenCalled();
    await scan.scan(); expect(discover).toHaveBeenCalledTimes(2);
    await scan.scan(); expect(sweepLocal).toHaveBeenCalledTimes(1);
    scan.invalidate(); await scan.scan(); expect(discover).toHaveBeenCalledTimes(3);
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

  it('reconciles a new root and retains a failed changes scan as an issue', async () => {
    let root = { id: 'one' }; const changes = vi.fn().mockResolvedValue(false);
    const discover = vi.fn(async () => {}); const sweepLocal = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes, discover, sweepLocal });
    await scan.scan(); root = { id: 'two' }; await scan.scan();
    expect(discover).toHaveBeenCalledTimes(2);
    changes.mockRejectedValueOnce(new Error('invalid cursor'));
    await expect(scan.scan()).rejects.toThrow('invalid cursor');
    expect(discover).toHaveBeenCalledTimes(3);
    await scan.scan(); expect(discover).toHaveBeenCalledTimes(4);
    expect(sweepLocal).not.toHaveBeenCalled();
  });
});
