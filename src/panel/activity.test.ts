import { describe, it, expect, vi } from 'vitest';
import { ActivityStore } from './activity';
import { ActivityModal } from './activity-modal';

describe('ActivityStore', () => {
  it('tracks a job from start to finish, notifies, keeps issues and a pending action', () => {
    const store = new ActivityStore();
    const cb = vi.fn();
    store.subscribe(cb);
    const cancel = vi.fn();
    const job = store.start('Drive check', cancel);
    expect(store.running()?.title).toBe('Drive check');
    store.running()?.cancel?.();
    expect(cancel).toHaveBeenCalled();
    job.progress(3, 10, 'a/b.md');
    expect(store.running()).toMatchObject({ done: 3, total: 10, current: 'a/b.md' });
    job.issue('a/c.md', 'Drive 500');
    const run = vi.fn();
    job.finish('done', { label: 'Sort 12 files', run });
    expect(store.running()).toBeUndefined();
    const awaiting = store.awaiting();
    expect(awaiting).toMatchObject({ state: 'done', summary: 'done', issues: [{ path: 'a/c.md', reason: 'Drive 500' }] });
    expect(awaiting?.cancel).toBeUndefined();
    store.clearAction(awaiting!);
    expect(store.awaiting()).toBeUndefined();
    expect(cb).toHaveBeenCalled();
  });

  it('retains Repair approvals through repeated discovery completions without growing ordinary history', () => {
    const store = new ActivityStore();
    const relink = vi.fn(); const trash = vi.fn();
    store.start('Repair: relink').finish('Approval needed', { label: 'Sort 12 files', run: relink });
    const relinkJob = store.awaiting()!;
    store.start('Repair: trash').finish('Approval needed', { label: 'Trash 37 files', run: trash });
    const trashJob = store.awaiting()!;
    const active = store.start('Discovery still running');
    for (let k = 0; k < 12; k++) store.start('Discovering Drive files').finish('Complete');

    expect(store.awaiting()).toBe(trashJob);
    expect(store.jobs()).toEqual(expect.arrayContaining([relinkJob, trashJob]));
    expect(store.jobs().filter(j => j.state !== 'running' && !j.action)).toHaveLength(6);
    expect(store.running()?.title).toBe('Discovery still running');
    expect(relink).not.toHaveBeenCalled(); expect(trash).not.toHaveBeenCalled();

    // Dismissing one approval must not dismiss the other or retain old history.
    store.clearAction(trashJob);
    expect(store.awaiting()).toBe(relinkJob); expect(store.jobs()).not.toContain(trashJob);
    relinkJob.action!.run(); store.clearAction(relinkJob);
    expect(relink).toHaveBeenCalledOnce(); expect(trash).not.toHaveBeenCalled();
    expect(store.awaiting()).toBeUndefined(); expect(store.jobs()).not.toContain(relinkJob);
    expect(store.jobs().filter(j => j.state !== 'running')).toHaveLength(6);
    active.cancelled();
  });

  it('renders live scan counts instead of Preparing while the final total is unknown', () => {
    const store = new ActivityStore(); const job = store.start('Discovery');
    job.progress(2, 0, 'projects/note.md', 'Scanning folders: 3/12 folders scanned · 2 files checked');
    const count = { setText: vi.fn() }; const current = { setText: vi.fn() };
    ActivityModal.prototype['fillProgress']({ fill: { setCssProps: vi.fn() }, bar: { toggleClass: vi.fn() }, count, current } as never, store.running()!);
    expect(count.setText).toHaveBeenCalledWith('Scanning folders: 3/12 folders scanned · 2 files checked');
    expect(current.setText).toHaveBeenCalledWith('note.md');
    job.progress(3, 5, 'next.md');
    expect(store.running()?.progressText).toBeUndefined();
  });

  it('keeps only the last 6 finished jobs, never drops a running one', () => {
    const store = new ActivityStore();
    const running = store.start('long');
    for (let k = 0; k < 9; k++) store.start(`job ${k}`).finish('ok');
    expect(store.jobs().filter((j) => j.state !== 'running')).toHaveLength(6);
    expect(store.running()).toBeDefined();
    running.cancelled();
    expect(store.jobs().every((j) => j.state !== 'running')).toBe(true);
  });
});
