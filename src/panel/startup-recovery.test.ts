import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoveryFixture, item } from '../test-support/discovery-fixture';
import { ActivityModal } from './activity-modal';
import { ActivityStore } from './activity';
import { DriveTreeView } from './tree-view';
import { SyncStatusStore } from './sync-status';
import { startupActivity } from './startup-activity';
import { CancelToken, CancelledError } from '../util/cancel-token';
import { NetworkError } from '../util/network-error';
import { setLang } from '../i18n';
import { activityElement } from '../test-support/activity-dom';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

// Obsidian's element helpers over real DOM nodes, so assertions exercise the
// same Activity and sidebar renderers used in the plugin.
function element(tag = 'div', options?: { cls?: string; text?: string }): HTMLElement {
  const el = document.createElement(tag);
  el.className = options?.cls ?? '';
  el.textContent = options?.text ?? '';
  const create = (tag: string, opts?: { cls?: string; text?: string }) => el.appendChild(element(tag, opts));
  return Object.assign(el, {
    empty: () => el.replaceChildren(),
    setText: (value: string) => { el.textContent = value; },
    setAttr: (name: string, value: string) => el.setAttribute(name, value),
    addClass: (cls: string) => el.classList.add(cls),
    toggleClass: (cls: string, enabled: boolean) => el.classList.toggle(cls, enabled),
    setCssProps: (props: Record<string, string>) => {
      for (const [name, value] of Object.entries(props)) el.style.setProperty(name, value);
    },
    createEl: create, createDiv: (opts?: { cls?: string; text?: string }) => create('div', opts),
    createSpan: (opts?: { cls?: string; text?: string }) => create('span', opts),
  });
}

function ui(activity: ActivityStore) {
  const store = new SyncStatusStore();
  const band = element();
  const retry = vi.fn(); const openActivity = vi.fn(); const reconnect = vi.fn();
  const view = Object.create(DriveTreeView.prototype) as DriveTreeView;
  Reflect.set(view, 'bandEl', band);
  Reflect.set(view, 'statusSource', { store, activity, retry, openActivity, reconnect });
  const modal = new ActivityModal({} as never, activity, vi.fn());
  const content = element();
  Object.assign(modal, { contentEl: content });
  const render = () => {
    modal['render']();
    const card = content.querySelector<HTMLElement>('.dod-job')!;
    view['renderBand']();
    return { paused: card.classList.contains('is-paused'), activity: card.textContent ?? '', sidebar: band.textContent ?? '',
      currentStep: card.querySelector('[aria-current="step"]')?.textContent?.slice(1),
      completedSteps: Array.from(card.querySelectorAll('.dod-job-steps .is-complete')).map(row => row.textContent?.slice(1)),
      diagnostics: card.querySelector('.dod-job-diagnostics')?.textContent ?? '' };
  };
  return { store, band, retry, openActivity, reconnect, render };
}

describe('startup recovery UI during real scoped discovery', () => {
  beforeEach(() => { setLang('en'); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('joins resumed recovery before discovery even with a previously verified baseline', async () => {
    const f = await discoveryFixture([item('GOOD', 'good', 'ROOT', true)]);
    f.replayable(); await f.scanner.scan();
    const bad = item('BAD', 'bad', 'ROOT', true); const duplicate = item('TWO', 'same.md', 'BAD');
    f.add(bad); f.add(item('ONE', 'same.md', 'BAD')); f.add(duplicate); f.changes([bad]);
    await expect(f.scanner.manual(new CancelToken())).rejects.toThrow('Ambiguous Drive path');
    duplicate.name = 'other.md'; f.changes([duplicate]); f.time(60_000);
    const restarted = await f.restart(); const entered = deferred(); const release = deferred();
    f.before(async request => { if (new URL(request.url).pathname.endsWith('/changes')) { entered.resolve(); await release.promise; } });
    const owner = restarted.activity.start('Startup sync'); const first = startupActivity(owner);
    const scan = restarted.scanner.scan(first.report, first.discovery).then(() => owner.finish('Complete'));
    await entered.promise;
    const joining = restarted.activity.start('Manual check'); const second = startupActivity(joining);
    const joined = restarted.scanner.manual(new CancelToken(), second.report, second.discovery).then(() => joining.finish('Complete'));
    try {
      const [late, original] = restarted.activity.jobs();
      expect(late.plan).toEqual(original.plan);
      expect(late.request).toEqual(original.request);
      expect(late.request?.phase).toBe('waiting');
      const display = ui(restarted.activity).render();
      expect(display.activity).toContain('Continuing the saved Drive check on this device.');
      expect(display.diagnostics).toContain('GET /drive/v3/changes');
      expect(display.sidebar).toContain('Full Drive check 1/6 · Prepare full check');
    } finally { release.resolve(); await Promise.all([scan, joined]); }
    expect(f.reasons.filter(reason => reason === 'manual')).toHaveLength(1); // the original failed pass only
    expect((await f.checkpoints.cursor.load()).recovery).toBeUndefined();
  });

  it.each(['finish', 'cancel joining caller'])('shows saved recovery and late joins in the full modal and sidebar: %s', async outcome => {
    const duplicate = item('TWO', 'same.md', 'BAD');
    const f = await discoveryFixture([item('GOOD', 'good', 'ROOT', true), item('NOTE', 'note.md', 'GOOD'),
      item('BAD', 'bad', 'ROOT', true), item('ONE', 'same.md', 'BAD'), duplicate]);
    f.replayable(); await expect(f.scanner.scan()).rejects.toThrow('Ambiguous Drive path');
    duplicate.name = 'other.md'; f.changes([duplicate]);
    const restarted = await f.restart();
    const entered = deferred(); const release = deferred();
    f.before(async request => {
      if (new URL(request.url).searchParams.get('q')?.includes("'BAD'")) { entered.resolve(); await release.promise; }
    });
    const ownerHandle = restarted.activity.start('Startup sync');
    const owner = restarted.activity.jobs()[0];
    const progress = startupActivity(ownerHandle);
    const modal = new ActivityModal({} as never, restarted.activity, vi.fn());
    const content = activityElement('div');
    Object.assign(modal, { contentEl: content, modalEl: activityElement('div'), titleEl: activityElement('div') });
    modal.onOpen();
    const sidebar = ui(restarted.activity);
    const original = restarted.scanner.scan(progress.report, progress.discovery).then(() => ownerHandle.finish('Complete'));
    await entered.promise;
    const cancel = new CancelToken();
    const joiningHandle = restarted.activity.start('Manual check', () => cancel.cancel());
    const joining = restarted.activity.jobs()[0];
    const observer = startupActivity(joiningHandle, cancel);
    const joined = restarted.scanner.manual(cancel, observer.report, observer.discovery).then(
      () => joiningHandle.finish('Complete'), error => { if (error instanceof CancelledError) joiningHandle.cancelled(); else joiningHandle.fail(String(error)); });
    try {
      await vi.waitFor(() => expect(content.querySelectorAll('.is-running .dod-job-diagnostics')).toHaveLength(2));
      expect(content.textContent).toContain('Continuing the saved Drive check on this device.');
      expect(content.textContent).toContain('Folders scanned: 2/3 found so far');
      expect(content.textContent).toContain('GET /drive/v3/files');
      for (const job of [owner, joining]) {
        expect(job.plan?.current).toBe(3);
        expect(job.request?.phase).toBe('waiting');
        expect(job.progressText).toContain('Files checked: 1/1 found so far');
      }
      expect(joining.plan).toEqual(owner.plan);
      expect(joining.request).toEqual(owner.request);
      expect(joining.progressText).toEqual(owner.progressText);
      expect(sidebar.render().sidebar).toContain('Scan Drive folders');
      expect(sidebar.render().sidebar).toContain('2/3 found so far');
      if (outcome === 'cancel joining caller') {
        const card = Array.from(content.querySelectorAll<HTMLElement>('.dod-job')).find(el => el.querySelector('.dod-job-title')?.textContent === 'Manual check')!;
        (card.querySelector('button') as HTMLButtonElement).click();
        expect(cancel.isCancelled).toBe(true);
        expect(owner.state).toBe('running');
      }
    } finally { release.resolve(); await Promise.all([original, joined]); }
    await vi.waitFor(() => expect(content.querySelectorAll('[role="progressbar"]')).toHaveLength(0));
    expect(owner.state).toBe('done');
    expect(joining.state).toBe(outcome === 'finish' ? 'done' : 'cancelled');
    expect(sidebar.render().sidebar).not.toContain('Scanning Drive folders');
    expect((await f.checkpoints.cursor.load()).recovery).toBeUndefined();
    modal.onClose();
  });

  it.each(['startup first', 'repair first'])('shares live discovery with joining jobs, %s', async order => {
    const f = await discoveryFixture([item('NOTE', 'note.md')]);
    const entered = deferred(); const release = deferred();
    f.before(async request => {
      if (new URL(request.url).pathname === '/drive/v3/files') { entered.resolve(); await release.promise; }
    });
    const startupJob = () => startupActivity(f.activity.start('Startup sync'));
    const repairJob = () => startupActivity(f.activity.start('Repair'));
    const first = order === 'startup first' ? startupJob() : repairJob();
    const initial = order === 'startup first' ? f.scanner.scan(first.report, first.discovery)
      : f.scanner.manual(new CancelToken(), first.report, first.discovery);
    await entered.promise;
    const second = order === 'startup first' ? repairJob() : startupJob();
    const joined = order === 'startup first' ? f.scanner.manual(new CancelToken(), second.report, second.discovery)
      : f.scanner.scan(second.report, second.discovery);
    try {
      expect(f.activity.jobs()).toHaveLength(2); // the existing repair and startup, no discovery card
      for (const job of f.activity.jobs()) {
        expect(job.step).toContain('Scanning Drive folders…');
        expect(job.progressText).toBe('Folders scanned: 0/1 found so far · Files checked: 0/0 found so far');
        expect(job.request).toMatchObject({ endpoint: 'GET /drive/v3/files', phase: 'waiting' });
      }
      const display = ui(f.activity).render();
      for (const text of [display.activity, display.sidebar]) {
        expect(text).toContain('Scan Drive folders');
        expect(text).toContain('Folders scanned: 0/1 found so far');
        expect(text).toContain('Check latest Drive changes');
        expect(text).not.toContain('Waiting for folder discovery');
      }
    } finally { release.resolve(); await Promise.all([initial, joined]); }
    expect(f.requests.filter(r => new URL(r.url).pathname === '/drive/v3/files')).toHaveLength(1);
    expect(f.files.get('note.md')).toBe('downloaded note');
    for (const job of f.activity.jobs()) {
      expect(job.step).toBe('Checking device files · 1 checked');
      expect(job.plan?.remaining).toEqual([]);
      expect(job.progressText).toBeUndefined();
    }
  });

  it.each(['finish', 'cancel repair'])('shares observerless background inventory with a later repair: %s', async outcome => {
    const f = await discoveryFixture([]);
    f.replayable(); await f.scanner.scan();
    f.add(item('SUB', 'sub', 'ROOT', true));
    f.time(3_600_000);
    const rootEntered = deferred(); const rootRelease = deferred();
    const subEntered = deferred(); const subRelease = deferred();
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname !== '/drive/v3/files') return;
      if (url.searchParams.get('q')?.includes("'ROOT'")) { rootEntered.resolve(); await rootRelease.promise; }
      else { subEntered.resolve(); await subRelease.promise; }
    });
    const scan = f.scanner.scan(); // same entry point as a scheduled poll after startup
    await rootEntered.promise;
    const owner = f.activity.running()!;
    const cancel = new CancelToken();
    const progress = startupActivity(f.activity.start('Settings repair'), cancel);
    const joined = f.scanner.manual(cancel, progress.report, progress.discovery);
    const repair = joined.catch((error: unknown) => error);
    try {
      expect(f.activity.jobs().filter(job => job.state === 'running')).toHaveLength(2);
      expect(owner.title).toBe('Discovery');
      const display = ui(f.activity).render();
      for (const text of [display.activity, display.sidebar]) {
        expect(text).toContain('Folders scanned: 0/1 found so far');
        expect(text).toContain('Hourly check');
        expect(text).toContain('Save check progress');
      }
      expect(display.activity).toContain('GET /drive/v3/files');
      expect(display.activity).toContain('Requested fields: nextPageToken');
      expect(display.activity).toContain('Waiting for Drive response');
      expect(display.diagnostics).not.toMatch(/fixture-only|ROOT|SUB|in parents/);
      rootRelease.resolve(); await subEntered.promise;
      const advanced = ui(f.activity).render();
      for (const text of [advanced.activity, advanced.sidebar]) expect(text).toContain('Folders scanned: 1/2 found so far');
      expect(owner.progressText).toBe('1/2 folders');
      expect(f.activity.running()?.request?.phase).toBe('waiting');
      if (outcome === 'cancel repair') {
        f.activity.running()?.cancel?.();
        expect(cancel.isCancelled).toBe(true);
      }
    } finally { rootRelease.resolve(); subRelease.resolve(); await Promise.all([scan, repair]); }
    if (outcome === 'cancel repair') expect(await repair).toBeInstanceOf(CancelledError);
    else expect(await repair).toBeUndefined();
    expect(owner.state).toBe('done');
    expect(f.reasons).toEqual(['startup', 'scheduled']);
    expect(f.scanner.pendingIssue()).toBeUndefined();
    expect(f.activity.running()?.request).toBeUndefined();
    expect((await f.checkpoints.cursor.load()).inventoryVerifiedAt).toBe(3_600_000);
  });

  it('returns both views to live progress after a failed manual inventory is retried', async () => {
    const f = await discoveryFixture([]);
    f.replayable(); await f.scanner.scan();
    const cancel = new CancelToken();
    const handle = f.activity.start('Settings repair', () => cancel.cancel());
    const first = startupActivity(handle, cancel);
    f.before(async request => {
      if (new URL(request.url).pathname === '/drive/v3/files') throw new NetworkError('Synthetic offline failure');
    });
    await expect(f.scanner.manual(cancel, first.report, first.discovery)).rejects.toThrow('Synthetic offline failure');
    handle.pause(); // resumable() pauses this same job while waiting for reconnection
    const paused = ui(f.activity).render();
    expect(paused.paused).toBe(true);
    expect(paused.activity).toContain('Paused: will retry');
    expect(paused.sidebar).toContain('paused');
    const entered = deferred(); const release = deferred();
    f.before(async request => {
      if (new URL(request.url).pathname === '/drive/v3/files') { entered.resolve(); await release.promise; }
    });
    const resumed = startupActivity(handle, cancel);
    const retry = f.scanner.manual(cancel, resumed.report, resumed.discovery);
    await entered.promise;
    try {
      const display = ui(f.activity).render();
      expect(display.paused).toBe(false);
      for (const text of [display.activity, display.sidebar]) {
        expect(text).toContain('Scan Drive folders');
        expect(text).toContain('Folders scanned: 0/1 found so far');
        expect(text).not.toContain('paused');
        expect(text).not.toContain('Paused:');
      }
      expect(display.activity).toContain('Waiting for Drive response');
      expect(f.activity.running()?.cancel).toBeTypeOf('function');
      expect(f.activity.jobs().filter(job => job.state === 'running')).toHaveLength(1);
    } finally { release.resolve(); await retry; }
    expect(f.scanner.pendingIssue()).toBeUndefined();
    expect(f.activity.running()?.paused).toBe(false);
  });

  it('cancels a joining repair without cancelling the shared startup inventory', async () => {
    const f = await discoveryFixture([]);
    const entered = deferred(); const release = deferred();
    f.before(async request => {
      if (new URL(request.url).pathname === '/drive/v3/files') { entered.resolve(); await release.promise; }
    });
    const startupProgress = startupActivity(f.activity.start('Startup sync'));
    const startup = f.scanner.scan(startupProgress.report, startupProgress.discovery);
    await entered.promise;
    const cancel = new CancelToken();
    const repairProgress = startupActivity(f.activity.start('Repair'), cancel);
    const repair = expect(f.scanner.manual(cancel, repairProgress.report, repairProgress.discovery)).rejects.toThrow('Cancelled');
    f.activity.running()?.cancel?.();
    expect(cancel.isCancelled).toBe(true);
    release.resolve();
    await Promise.all([startup, repair]);
    expect(f.scanner.pendingIssue()).toBeUndefined();
    expect((await f.checkpoints.cursor.load()).changesRootId).toBe('ROOT');
  });

  it('shows the known file backlog and scan reason even after all folders have been listed', async () => {
    const f = await discoveryFixture(Array.from({ length: 200 }, (_, i) => item(`NOTE${i}`, `note${i}.md`)));
    const entered = deferred(); const release = deferred();
    f.before(async request => {
      if (new URL(request.url).searchParams.get('alt') === 'media') { entered.resolve(); await release.promise; }
    });
    const progress = startupActivity(f.activity.start('Startup sync'));
    const scan = f.scanner.scan(progress.report, progress.discovery);
    await entered.promise;
    try {
      const display = ui(f.activity).render();
      for (const text of [display.activity, display.sidebar]) {
        expect(text).toContain('Scanning Drive folders… · Startup');
        expect(text).toContain('Folders scanned: 1/1 found so far · Files checked: 0/200 found so far');
        expect(text).toContain('Check latest Drive changes');
      }
      expect(f.activity.running()?.total).toBe(0); // discovery is still growing
    } finally { release.resolve(); await scan; }
    expect(f.activity.running()?.progressText).toBeUndefined();
    expect(f.activity.running()?.step).toBe('Checking device files · 200 checked');
  });

  it.each(['listing', 'ancestry'])('shows a pending %s request, elapsed wait and its response', async kind => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const f = await discoveryFixture([]);
    f.replayable(); await f.scanner.scan();
    f.time(3_600_000);
    const entered = deferred(); const release = deferred();
    f.before(async request => {
      const url = new URL(request.url);
      if (kind === 'listing' ? url.pathname === '/drive/v3/files'
        : url.pathname.endsWith('/ROOT') && url.searchParams.get('fields') === 'parents,mimeType,trashed') {
        entered.resolve(); await release.promise;
      }
    });
    const progress = startupActivity(f.activity.start('Startup sync'));
    const scan = f.scanner.scan(progress.report, progress.discovery);
    await entered.promise;
    try {
      await vi.advanceTimersByTimeAsync(8000);
      const display = ui(f.activity).render();
      expect(display.activity).toContain(kind === 'listing' ? 'GET /drive/v3/files' : 'GET /drive/v3/files/{fileId}');
      expect(display.activity).toContain(kind === 'listing' ? 'Requested fields: nextPageToken,incompleteSearch,files(' : 'Requested fields: parents,mimeType,trashed');
      expect(display.activity).toContain('Waiting for Drive response · 0:08');
      expect(display.sidebar).toContain('Scan Drive folders');
      expect(display.diagnostics).not.toMatch(/fixture-only|ROOT|[?&]q=|in parents/);
    } finally { release.resolve(); await scan; }
    const display = ui(f.activity).render();
    expect(display.activity).not.toContain('Last response: HTTP 200'); // Previous step's requests are cleared.
    expect(display.activity).not.toContain('Waiting for Drive response');
    expect(display.sidebar).toContain('Check device files');
    expect(f.activity.running()?.request).toBeUndefined();
  });

  it('keeps the failed listing request in Activity when discovery fails', async () => {
    const f = await discoveryFixture([]);
    const entered = deferred(); const release = deferred();
    f.before(async request => {
      if (new URL(request.url).pathname === '/drive/v3/files') {
        entered.resolve(); await release.promise; throw new NetworkError('Synthetic transport failure');
      }
    });
    const handle = f.activity.start('Startup sync');
    const progress = startupActivity(handle);
    const scan = f.scanner.scan(progress.report, progress.discovery).catch(error => handle.fail(String(error)));
    await entered.promise;
    const before = ui(f.activity);
    expect(before.render().activity).toContain('Waiting for Drive response');
    release.resolve(); await scan;
    const modal = new ActivityModal({} as never, f.activity, vi.fn()); const card = element();
    Object.assign(modal, { contentEl: card }); modal['render']();
    expect(card.textContent).toContain('Synthetic transport failure');
    expect(card.textContent).toContain('GET /drive/v3/files');
    expect(card.textContent).toContain('Last request stopped while waiting for Drive');
  });

  it.each(['Changes request', 'targeted listing'])('replays catch-up to a late join during a pending %s', async pending => {
    const f = await discoveryFixture([item('NOTE', 'note.md')]);
    f.replayable(); await f.scanner.scan();
    await f.checkpoints.cursor.save({ changesToken: '0' });
    const restarted = await f.restart();
    const feedEntered = deferred(); const feedRelease = deferred();
    const listingEntered = deferred(); const listingRelease = deferred();
    let changes = 0;
    let catchingUp = false;
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname === '/drive/v3/changes' && ++changes === 2) {
        catchingUp = true;
        feedEntered.resolve(); await feedRelease.promise;
      } else if (catchingUp && url.pathname === '/drive/v3/files') {
        listingEntered.resolve(); await listingRelease.promise;
      }
    });
    const cancel = new CancelToken();
    const ownerProgress = startupActivity(restarted.activity.start('Repair'), cancel);
    const owner = restarted.scanner.manual(cancel, ownerProgress.report, ownerProgress.discovery);
    await feedEntered.promise;
    if (pending === 'targeted listing') {
      const added = item('ADDED', 'added.md');
      f.add(added); f.changes([added]);
      feedRelease.resolve(); await listingEntered.promise;
    }
    const originalJob = restarted.activity.running()!;
    const original = ui(restarted.activity).render();
    const joinedProgress = startupActivity(restarted.activity.start('Startup sync'));
    const joined = restarted.scanner.scan(joinedProgress.report, joinedProgress.discovery);
    try {
      const joiningJob = restarted.activity.running()!;
      const display = ui(restarted.activity).render();
      expect(joiningJob.plan).toEqual(originalJob.plan);
      expect(joiningJob.step).toBe(originalJob.step);
      expect(joiningJob.progressText).toBe(originalJob.progressText);
      expect(joiningJob.request).toEqual(originalJob.request);
      expect(display.sidebar).toBe(original.sidebar);
      expect(original.currentStep).toBe('Check latest Drive changes');
      expect(display.currentStep).toBe(original.currentStep);
      expect(display.completedSteps).toEqual(original.completedSteps);
      expect(display.completedSteps).toContain('Scan Drive folders');
      for (const text of [original.activity, original.sidebar, display.activity, display.sidebar]) {
        expect(text).toContain('Check latest Drive changes');
        expect(text).toContain('Check device files');
        expect(text).not.toContain('Full Drive check 4/6 · Scan Drive folders');
        expect(text).not.toContain('Next: Check latest Drive changes');
      }
      expect(display.activity).toContain(pending === 'Changes request' ? 'GET /drive/v3/changes' : 'GET /drive/v3/files');
      expect(display.activity).toContain('Waiting for Drive response');
      expect(restarted.activity.jobs()).toHaveLength(2); // retain the owner; no extra discovery card
    } finally { feedRelease.resolve(); listingRelease.resolve(); await Promise.all([owner, joined]); }
    for (const job of restarted.activity.jobs()) {
      expect(job.plan?.phase).toBe('Full Drive check 6/6 · Check device files');
      expect(job.plan?.remaining).toEqual([]);
      expect(job.request).toBeUndefined();
    }
    expect(restarted.scanner.pendingIssue()).toBeUndefined();
    expect((await f.checkpoints.cursor.load()).changesRootId).toBe('ROOT');
    if (pending === 'targeted listing') expect(f.files.get('added.md')).toBe('downloaded note');
  });

  it('shows only applicable phases for overdue saved-cursor inventory and keeps a clean relaunch lightweight', async () => {
    const f = await discoveryFixture([]);
    f.replayable(); await f.scanner.scan();
    f.time(3_600_000);
    const restarted = await f.restart();
    const checkpointEntered = deferred(); const checkpointRelease = deferred();
    const save = f.checkpoints.cursor.save;
    vi.spyOn(f.checkpoints.cursor, 'save').mockImplementation(async data => {
      if (data.inventoryVerifiedAt === 3_600_000) { checkpointEntered.resolve(); await checkpointRelease.promise; }
      await save(data);
    });
    const localEntered = deferred(); const localRelease = deferred();
    const sweep = restarted.sync.sweepLocal.bind(restarted.sync);
    vi.spyOn(restarted.sync, 'sweepLocal').mockImplementation(async (valid, onItem) => {
      localEntered.resolve(); await localRelease.promise;
      await sweep(valid, onItem);
    });
    const entered = deferred(); const release = deferred();
    f.before(async request => {
      if (new URL(request.url).pathname === '/drive/v3/files') { entered.resolve(); await release.promise; }
    });
    const progress = startupActivity(restarted.activity.start('Startup sync'));
    const scan = restarted.scanner.scan(progress.report, progress.discovery);
    await entered.promise;
    try {
      const display = ui(restarted.activity).render();
      for (const text of [display.activity, display.sidebar]) {
        expect(text).toContain('Scan Drive folders');
        expect(text).toContain('Scanning Drive folders… · Hourly check');
        expect(text).toContain('Save check progress');
        expect(text).not.toContain('Prepare full check');
        expect(text).not.toContain('catch up');
      }
      expect(display.currentStep).toBe('Scan Drive folders');
      expect(display.completedSteps).toEqual([]);
      expect(display.sidebar).toContain('Full Drive check 1/3 · Scan Drive folders');
    } finally { release.resolve(); }
    await checkpointEntered.promise;
    const checkpoint = ui(restarted.activity).render();
    expect(checkpoint.currentStep).toBe('Save check progress');
    expect(checkpoint.completedSteps).toEqual(['Scan Drive folders']);
    for (const text of [checkpoint.activity, checkpoint.sidebar]) {
      expect(text).toContain('Save check progress');
      expect(text).toContain('Check device files');
      expect(text).not.toContain('Folders scanned:');
      expect(text).not.toContain('Files checked:');
      expect(text).not.toContain('Waiting for Drive response');
    }
    const joining = startupActivity(restarted.activity.start('Joining repair'));
    const joined = restarted.scanner.manual(new CancelToken(), joining.report, joining.discovery);
    expect(ui(restarted.activity).render().sidebar).toContain('Full Drive check 2/3 · Save check progress');
    checkpointRelease.resolve();
    await localEntered.promise;
    const local = ui(restarted.activity).render();
    expect(local.currentStep).toBe('Check device files');
    expect(local.completedSteps).toEqual(['Scan Drive folders', 'Save check progress']);
    for (const text of [local.activity, local.sidebar]) {
      expect(text).toContain('Check device files');
      expect(text).not.toContain('Next:');
      expect(text).not.toContain('Folders scanned:');
    }
    localRelease.resolve(); await Promise.all([scan, joined]);
    f.time(3_600_001); f.requests.length = 0;
    const clean = await f.restart();
    const cleanProgress = startupActivity(clean.activity.start('Startup sync'));
    await clean.scanner.scan(cleanProgress.report, cleanProgress.discovery);
    expect(clean.activity.running()?.plan).toMatchObject({
      steps: ['Check Drive changes', 'Check device files'], current: 1, remaining: [],
    });
    expect(f.requests.map(r => new URL(r.url).pathname)).toEqual(['/drive/v3/changes']);
  });
});
