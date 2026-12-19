import { describe, it, expect, vi } from 'vitest';
import { ActivityStore } from './activity';
import { ActivityModal } from './activity-modal';
import { setLang } from '../i18n';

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

  it('updates elapsed time while Activity is open even without progress events', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'performance', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    setLang('en');
    try {
      const store = new ActivityStore();
      const elapsed = { setText: vi.fn() };
      const modal = new ActivityModal({} as never, store, vi.fn());
      const card = {
        createDiv: vi.fn(() => card), createEl: vi.fn(),
        createSpan: vi.fn(({ cls }: { cls?: string } = {}) => cls === 'dod-job-elapsed' ? elapsed : card),
        setCssProps: vi.fn(), setText: vi.fn(), toggleClass: vi.fn(),
      };
      vi.spyOn(modal as unknown as { render(): void }, 'render')
        .mockImplementation(() => modal['renderJob'](card as never, store.jobs()[0]));
      const job = store.start('Startup sync');
      modal.onOpen();
      expect(elapsed.setText).toHaveBeenLastCalledWith('Elapsed 0:00');
      await vi.advanceTimersByTimeAsync(3200);
      expect(elapsed.setText).toHaveBeenLastCalledWith('Elapsed 0:03');

      vi.setSystemTime(Date.now() - 3_600_000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(elapsed.setText).toHaveBeenLastCalledWith('Elapsed 0:04');
      job.step('Reading Drive change feed · page 2');
      job.fail('Drive request timed out');
      await vi.advanceTimersByTimeAsync(2000);
      expect(elapsed.setText).toHaveBeenLastCalledWith('Elapsed 0:04');
      expect(card.createDiv).toHaveBeenCalledWith({
        text: 'Last step: Reading Drive change feed · page 2', cls: 'dod-job-summary',
      });
      modal.onClose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('labels failed discovery counters as progress rather than a step', () => {
    setLang('en');
    const store = new ActivityStore();
    const job = store.start('Drive scan');
    job.progress(5, 0, undefined, 'Scanned: 2/4 folders · 5 files checked');
    job.fail('Drive request timed out');
    const card = { createDiv: vi.fn(() => card), createSpan: () => ({ setText: vi.fn() }) };
    const modal = new ActivityModal({} as never, store, vi.fn());
    modal['renderJob'](card as never, store.jobs()[0]);
    expect(card.createDiv).toHaveBeenCalledWith({
      text: 'Last progress: Scanned: 2/4 folders · 5 files checked', cls: 'dod-job-summary',
    });
  });

  it('shows the active metadata request, previous HTTP result, and time spent waiting', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    setLang('en');
    try {
      const store = new ActivityStore();
      const job = store.start('Startup sync');
      const diagnostics = { setText: vi.fn() };
      const card = {
        createDiv: ({ cls }: { cls: string }) => cls === 'dod-job-diagnostics' ? diagnostics : card,
        createSpan: () => card, setText: vi.fn(), setCssProps: vi.fn(), toggleClass: vi.fn(),
      };
      const modal = new ActivityModal({} as never, store, vi.fn());
      const endpoint = 'GET /drive/v3/files/{fileId}';
      job.step('Checking Drive metadata', { done: 147, total: 428, current: 'notes/current.md' });
      job.request({ endpoint, phase: 'response', status: 200, startedAt: 0, finishedAt: 1000 });
      await vi.advanceTimersByTimeAsync(1000);
      job.request({ endpoint, phase: 'waiting', fields: 'trashed,parents,name,mimeType', startedAt: performance.now() });
      await vi.advanceTimersByTimeAsync(8000);
      modal['renderJob'](card as never, store.running()!);

      expect(diagnostics.setText).toHaveBeenLastCalledWith([
        'Current item: notes/current.md', endpoint, 'Requested fields: trashed,parents,name,mimeType',
        'Waiting for Drive response · 0:08', 'Last response: HTTP 200 after 0:01 · GET /drive/v3/files/{fileId}',
      ].join('\n'));

      job.fail('Drive request timed out');
      await vi.advanceTimersByTimeAsync(2000);
      modal['renderJob'](card as never, store.jobs()[0]);
      expect(diagnostics.setText).toHaveBeenLastCalledWith([
        'Last item: notes/current.md', endpoint, 'Requested fields: trashed,parents,name,mimeType',
        'Last request stopped while waiting for Drive · 0:08', 'Last response: HTTP 200 after 0:01 · GET /drive/v3/files/{fileId}',
      ].join('\n'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps completed metadata counts and the last HTTP response when the next phase fails', () => {
    setLang('en');
    const store = new ActivityStore();
    const job = store.start('Startup sync');
    const diagnostics = { setText: vi.fn() };
    const card = {
      createDiv: ({ cls }: { cls: string }) => cls === 'dod-job-diagnostics' ? diagnostics : card,
      createSpan: () => card,
      setText: vi.fn(),
    };
    const modal = new ActivityModal({} as never, store, vi.fn());
    job.step('Checking Drive metadata', { details: 'Available: 428 · Trashed or unavailable: 0 · Deferred: 0' });
    job.request({ endpoint: 'GET /drive/v3/files/{fileId}', phase: 'response', status: 200, startedAt: 0, finishedAt: 1000 });
    job.request();
    job.step('Applying Drive changes');
    job.fail('Could not apply change');
    modal['renderJob'](card as never, store.jobs()[0]);

    expect(diagnostics.setText).toHaveBeenLastCalledWith([
      'Available: 428 · Trashed or unavailable: 0 · Deferred: 0',
      'Last response: HTTP 200 after 0:01 · GET /drive/v3/files/{fileId}',
    ].join('\n'));
  });

  it('continues showing an in-flight scope check after a parallel request completes', () => {
    const store = new ActivityStore();
    const job = store.start('Startup sync');
    const target = { id: Symbol(), endpoint: 'GET /drive/v3/files/{fileId}', fields: 'name,parents', startedAt: 0 };
    const root = { id: Symbol(), endpoint: 'GET /drive/v3/files/{fileId}', fields: 'parents', startedAt: 10 };
    job.request({ ...target, phase: 'waiting' });
    job.request({ ...root, phase: 'waiting' });
    job.request({ ...root, phase: 'response', status: 200, finishedAt: 50 });
    expect(store.running()).toMatchObject({
      request: { id: target.id, phase: 'waiting' },
      lastResponse: { id: root.id, phase: 'response', status: 200 },
    });
  });

  it('retains a pending prefetched folder request when a phase clears completed diagnostics', () => {
    const store = new ActivityStore();
    const job = store.start('Startup sync');
    const pending = { id: Symbol(), endpoint: 'GET /drive/v3/files', fields: 'files(id,name)', startedAt: 0 };
    job.request({ ...pending, phase: 'waiting' });
    job.request({ id: Symbol(), endpoint: 'GET /drive/v3/files/{fileId}', startedAt: 1, finishedAt: 2, phase: 'response', status: 200 });
    job.request();
    expect(store.running()?.request).toMatchObject({ id: pending.id, phase: 'waiting' });
    job.request({ ...pending, phase: 'response', finishedAt: 10, status: 200 });
    job.request();
    expect(store.running()?.request).toBeUndefined();
    expect(store.running()?.lastResponse).toMatchObject({ id: pending.id, status: 200 });
  });

  it('shows the recovery phase and remaining steps together with folder counts', () => {
    setLang('en');
    const store = new ActivityStore();
    const job = store.start('Startup sync');
    job.step('Scanning Drive folders…', {
      progressText: 'Folders scanned: 74/196 found so far · Files checked: 522',
      plan: { phase: 'Recovery 4/6 · Scan Drive folders', remaining: ['Save checkpoint and catch up', 'Check local files'] },
    });
    const diagnostics = { setText: vi.fn() };
    const count = { setText: vi.fn() };
    const card = {
      createDiv: ({ cls }: { cls: string }) => cls === 'dod-job-diagnostics' ? diagnostics : card,
      createSpan: vi.fn(({ cls }: { cls?: string } = {}) => cls ? card : count),
      setText: vi.fn(), setCssProps: vi.fn(), toggleClass: vi.fn(),
    };
    const modal = new ActivityModal({} as never, store, vi.fn());
    modal['renderJob'](card as never, store.running()!);
    expect(count.setText).toHaveBeenCalledWith([
      'Recovery 4/6 · Scan Drive folders',
      'Scanning Drive folders…',
      'Folders scanned: 74/196 found so far · Files checked: 522',
    ].join('\n'));
    expect(diagnostics.setText).toHaveBeenCalledWith('Remaining phases: Save checkpoint and catch up → Check local files');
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
