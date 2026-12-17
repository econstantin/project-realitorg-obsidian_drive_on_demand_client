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
