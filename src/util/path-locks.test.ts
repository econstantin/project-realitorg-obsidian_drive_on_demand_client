import { describe, it, expect } from 'vitest';
import { PathLocks } from './path-locks';

describe('PathLocks.busy', () => {
  it('includes active and queued transfers until both finish', async () => {
    const locks = new PathLocks();
    let release!: () => void;
    const first = locks.run('note.md', () => new Promise<void>((resolve) => { release = resolve; }));
    const second = locks.run('note.md', async () => {});
    expect(locks.busy('note.md')).toBe(true);
    expect(locks.busy('other.md')).toBe(false);
    await Promise.resolve();
    release();
    await Promise.all([first, second]); await Promise.resolve();
    expect(locks.busy('note.md')).toBe(false);
  });

  it('clears a failed transfer so retrying cleanup is possible', async () => {
    const locks = new PathLocks();
    await expect(locks.run('note.md', async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    await Promise.resolve();
    expect(locks.busy('note.md')).toBe(false);
  });
});

describe('PathLocks.runMany', () => {
  it('reserves all paths before waiting for earlier transfers', async () => {
    const locks = new PathLocks();
    let releaseA!: () => void; let releaseB!: () => void;
    const a = locks.run('a.md', () => new Promise<void>(resolve => { releaseA = resolve; }));
    const b = locks.run('b.md', () => new Promise<void>(resolve => { releaseB = resolve; }));
    await Promise.resolve();
    let removed = false;
    const removal = locks.runMany(['b.md', 'a.md', 'a.md'], async () => { removed = true; });
    let refreshed = false;
    const refresh = locks.run('b.md', async () => { expect(removed).toBe(true); refreshed = true; });
    releaseA(); await a; await Promise.resolve();
    expect(removed).toBe(false); expect(refreshed).toBe(false);
    releaseB(); await Promise.all([b, removal, refresh]);
    expect(refreshed).toBe(true); expect(locks.busy('a.md')).toBe(false); expect(locks.busy('b.md')).toBe(false);
  });

  it('serializes overlapping batches regardless of path order without blocking unrelated files', async () => {
    const locks = new PathLocks(); let release!: () => void; const order: string[] = [];
    const first = locks.runMany(['a.md', 'b.md'], () => new Promise<void>(resolve => { order.push('first'); release = resolve; }));
    const second = locks.runMany(['b.md', 'a.md'], async () => { order.push('second'); });
    await locks.run('other.md', async () => { order.push('other'); });
    expect(order).toEqual(['first', 'other']); release(); await Promise.all([first, second]);
    expect(order).toEqual(['first', 'other', 'second']);
  });

  it('releases every reserved path after a failed removal', async () => {
    const locks = new PathLocks();
    await expect(locks.runMany(['a.md', 'b.md'], async () => { throw new Error('Deletion conflict'); })).rejects.toThrow('Deletion conflict');
    await locks.run('a.md', async () => {}); await Promise.resolve();
    expect(locks.busy('a.md')).toBe(false); expect(locks.busy('b.md')).toBe(false);
  });
});
