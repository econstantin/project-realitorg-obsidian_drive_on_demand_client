import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { ActivityStore } from './activity';
import { ActivityModal } from './activity-modal';
import { setLang } from '../i18n';
import { activityElement } from '../test-support/activity-dom';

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

  beforeEach(() => setLang('en'));
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren(); });

  function screen(store: ActivityStore) {
    const modal = new ActivityModal({} as never, store, vi.fn());
    const content = activityElement('div');
    Object.assign(modal, { contentEl: content, modalEl: activityElement('div'), titleEl: activityElement('div') });
    document.body.appendChild(content);
    modal['render']();
    return { modal, content, update: () => modal['update']() };
  }

  it('shows completed steps, one current-step bar and discovery counts with an unknown total', () => {
    const store = new ActivityStore(); const job = store.start('Startup sync');
    job.step('Scanning Drive folders…', { current: 'projects/note.md',
      progressText: 'Folders scanned: 3/12 found so far · Files checked: 2',
      plan: { phase: 'Full Drive check 2/3', remaining: ['Save check progress'],
        steps: ['Check metadata', 'Scan folders', 'Save check progress'], current: 1 } });
    const { content } = screen(store);
    const steps = content.querySelectorAll('.dod-job-steps li');
    expect(steps[0].classList.contains('is-complete')).toBe(true);
    expect(steps[0].textContent).toBe('✓Check metadata');
    expect(steps[1].getAttribute('aria-current')).toBe('step');
    expect(steps[2].classList.contains('is-complete')).toBe(false);
    expect(content.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
    expect(content.querySelector('.dod-job-meta')?.textContent).toContain('Files checked: 2');
    expect(content.querySelector('.dod-job-current')?.getAttribute('title')).toBe('projects/note.md');
    expect(content.querySelector('[role="progressbar"]')?.hasAttribute('aria-valuenow')).toBe(false);
    expect(content.querySelector('.dod-job-estimate')?.textContent).toBe('Time remaining unknown');
  });

  it('keeps waiting work visible and cancellable without duplicating the owner’s bar', () => {
    const store = new ActivityStore(); const owner = store.start('Startup sync');
    owner.step('Checking metadata', { done: 48, total: 74 });
    const cancel = vi.fn(); const repair = store.start('Drive check (resumed)', cancel);
    repair.waitFor(owner);
    const { content, update } = screen(store);
    expect(store.running()?.id).toBe(owner.id);
    expect(content.querySelectorAll('.dod-job-bar')).toHaveLength(1);
    expect(content.querySelector('.dod-job-secondary')?.textContent).toBe('Waiting for Startup sync');
    const button = content.querySelector('.is-secondary button') as HTMLButtonElement;
    button.click(); expect(cancel).toHaveBeenCalledOnce();
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe('Cancelling…');
    repair.cancelled(); update();
    expect(store.running()?.id).toBe(owner.id);
    owner.finish('Complete'); update();
    expect(content.querySelectorAll('.dod-job-bar')).toHaveLength(0);
  });

  it('keeps separate tasks’ progress and diagnostics visible through waiting and terminal transitions', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    // Happy DOM uses Node immediates for window animation frames; route them
    // through the controlled clock to exercise the modal subscription reliably.
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => window.setTimeout(() => cb(performance.now()), 16));
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => window.clearTimeout(id));
    const store = new ActivityStore();
    const cancelA = vi.fn(); const cancelB = vi.fn();
    const a = store.start('Download A', cancelA);
    a.step('Download files', { done: 12, total: 100, current: 'a/note.md' });
    a.request({ phase: 'waiting', endpoint: 'GET /drive/v3/files/{fileId}?alt=media', startedAt: performance.now() });
    const { modal, content } = screen(store);
    modal.onOpen();
    const b = store.start('Download B', cancelB);
    b.step('Download files', { done: 3, total: 20, current: 'b/note.md' });
    b.request({ phase: 'waiting', endpoint: 'GET /drive/v3/files', fields: 'files(id,name)', startedAt: performance.now() });
    await vi.advanceTimersByTimeAsync(50);
    const card = (title: string) => Array.from(content.querySelectorAll<HTMLElement>('.dod-job'))
      .find(el => el.querySelector('.dod-job-title')?.textContent === title)!;
    expect(content.querySelectorAll('[role="progressbar"]')).toHaveLength(2);
    expect(card('Download A').textContent).toContain('12 of 100');
    expect(card('Download A').textContent).toContain('a/note.md');
    expect(card('Download A').querySelector('.dod-job-diagnostics')?.textContent).toContain('?alt=media');
    expect(card('Download B').textContent).toContain('3 of 20');
    expect(card('Download B').querySelector('.dod-job-diagnostics')?.textContent).toContain('files(id,name)');
    const details = card('Download A').querySelector('details')!;
    details.open = true; details.dispatchEvent(new Event('toggle'));
    a.progress(13, 100, 'a/next.md');
    await vi.advanceTimersByTimeAsync(31_000);
    expect(card('Download A').textContent).toContain('13 of 100');
    expect(card('Download A').querySelector('details')).toBe(details);
    expect(details.open).toBe(true);
    for (const title of ['Download A', 'Download B']) {
      expect(card(title).querySelector('.dod-job-health')?.textContent).toContain('Waiting 0:31');
    }
    // A caller explicitly waiting for an owner has no second progress bar.
    a.waitFor(b); await vi.advanceTimersByTimeAsync(50);
    expect(content.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
    expect(card('Download A').textContent).toContain('Waiting for Download B');
    // Releasing that wait while the same owner remains primary must expand B.
    a.waitFor(); await vi.advanceTimersByTimeAsync(50);
    expect(content.querySelectorAll('[role="progressbar"]')).toHaveLength(2);
    (card('Download B').querySelector('button') as HTMLButtonElement).click();
    expect(cancelB).toHaveBeenCalledOnce(); expect(cancelA).not.toHaveBeenCalled();
    b.cancelled(); await vi.advanceTimersByTimeAsync(50);
    expect(card('Download A').textContent).toContain('13 of 100');
    a.fail('Download failed'); await vi.advanceTimersByTimeAsync(50);
    expect(content.querySelectorAll('[role="progressbar"]')).toHaveLength(0);
    expect(card('Download A').querySelector('.dod-job-diagnostics')?.textContent).toContain('Last request stopped');
    modal.onClose(); expect(vi.getTimerCount()).toBe(0);
  });

  it('updates counts, pause and cancel in place while keeping technical details and focus', () => {
    const store = new ActivityStore(); const job = store.start('Discovery', vi.fn());
    job.step('Scanning folders', { current: 'short.md' });
    const { content, update } = screen(store);
    const bar = content.querySelector('.dod-job-bar');
    const details = content.querySelector('.dod-job-technical') as HTMLDetailsElement;
    const button = content.querySelector('button') as HTMLButtonElement;
    const announcement = content.querySelector('.dod-job-meta > span')?.firstChild;
    details.open = true; button.focus();
    job.progress(10, 200, 'very/long/'.repeat(50) + 'note.md'); update();
    expect(content.querySelector('.dod-job-bar')).toBe(bar);
    expect(content.querySelector('.dod-job-technical')).toBe(details);
    expect(details.open).toBe(true); expect(document.activeElement).toBe(button);
    expect(content.querySelector('.dod-job-meta > span')?.firstChild).toBe(announcement);
    expect(bar?.getAttribute('aria-valuenow')).toBe('10');
    job.pause(); update();
    expect(content.querySelector('.is-paused')).toBeTruthy();
    expect(content.querySelector('.dod-job-health')?.textContent).toContain('Paused: will retry');
    job.step('Scanning folders', { done: 11, total: 200 }); job.setCancel(); update();
    expect(content.querySelector('.is-paused')).toBeNull();
    expect(button.hidden).toBe(true);
    expect(content.querySelector('.dod-job-technical')).toBe(details);
  });

  it('estimates only the current step after measured progress and warns about a slow request', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    const store = new ActivityStore(); const job = store.start('Drive check');
    job.step('Check metadata', { done: 0, total: 100 });
    const { content, update } = screen(store);
    await vi.advanceTimersByTimeAsync(10_000);
    job.step('Check metadata', { done: 50, total: 100 }); update();
    expect(content.querySelector('.dod-job-estimate')?.textContent).toBe('About 0:10 left in this step');
    job.request({ phase: 'waiting', endpoint: 'GET /drive/v3/files/{fileId}', startedAt: performance.now() });
    await vi.advanceTimersByTimeAsync(31_000); update();
    expect(content.querySelector('.dod-job-health')?.textContent).toBe('Waiting 0:31 for Drive');
    expect(content.querySelector('.dod-job-health')?.classList.contains('is-warning')).toBe(true);
    expect(content.querySelector('.dod-job-estimate')?.textContent).toBe('Time remaining unknown');
    job.step('Apply changes', { done: 0, total: 100 }); update();
    expect(content.querySelector('.dod-job-estimate')?.textContent).toBe('Time remaining unknown');
    job.pause(); update();
    expect(content.querySelector('.dod-job-estimate')?.textContent).toBe('Estimate paused until work resumes');
  });

  it('ticks elapsed and waiting time without progress events and stops the clock on close', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    const store = new ActivityStore(); const job = store.start('Drive check');
    job.request({ phase: 'waiting', endpoint: 'GET /drive/v3/changes', startedAt: performance.now() });
    const { modal, content } = screen(store);
    modal.onOpen(); await vi.advanceTimersByTimeAsync(8000);
    expect(content.querySelector('.dod-job-elapsed')?.textContent).toBe('Elapsed 0:08');
    expect(content.querySelector('.dod-job-health')?.textContent).toContain('Waiting for Drive response · 0:08');
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(content.querySelector('.dod-job-elapsed')?.textContent).toBe('Elapsed 0:09');
    job.step('Apply changes'); job.fail('Could not apply change');
    await vi.advanceTimersByTimeAsync(50);
    expect(content.querySelector('.dod-job-summary')?.textContent).toBe('Could not apply change');
    expect(content.querySelector('.dod-job-elapsed')?.textContent).toBe('Elapsed 0:09');
    modal.onClose(); expect(vi.getTimerCount()).toBe(0);
  });

  it('shows current-step diagnostics in fixed rows and retains failed request timing', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    const store = new ActivityStore(); const job = store.start('Startup sync');
    const endpoint = 'GET /drive/v3/files/{fileId}';
    job.step('Check metadata', { done: 147, total: 428, current: 'notes/current.md' });
    job.request({ endpoint, phase: 'response', status: 200, startedAt: 0, finishedAt: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    job.request({ endpoint, phase: 'waiting', fields: 'trashed,parents,name,mimeType', startedAt: performance.now() });
    await vi.advanceTimersByTimeAsync(8000);
    const { content, update } = screen(store);
    const rows = content.querySelectorAll('.dod-job-diagnostic-row');
    expect(rows).toHaveLength(7);
    expect(content.textContent).toContain('Last response: HTTP 200 after 0:01');
    expect(rows[0].getAttribute('title')).toBe('Current item: notes/current.md');
    job.fail('Drive request timed out'); await vi.advanceTimersByTimeAsync(2000); update();
    expect(content.textContent).toContain('Last request stopped while waiting for Drive · 0:08');
    expect(content.textContent).toContain('Last item: notes/current.md');
    expect(content.textContent).toContain('Last response: HTTP 200 after 0:01');
  });

  it('clears stale metadata totals and completed requests when the current step changes', () => {
    const store = new ActivityStore(); const job = store.start('Startup sync');
    job.step('Checking metadata', { details: 'Available: 428 · Trashed or unavailable: 0 · Deferred: 0' });
    job.request({ endpoint: 'GET /drive/v3/files/{fileId}', phase: 'response', status: 200, startedAt: 0, finishedAt: 1000 });
    job.step('Applying changes'); job.fail('Could not apply change');
    const { content } = screen(store);
    expect(content.textContent).toContain('Last step: Applying changes');
    expect(content.textContent).not.toContain('Available: 428');
    expect(content.textContent).not.toContain('HTTP 200');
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
