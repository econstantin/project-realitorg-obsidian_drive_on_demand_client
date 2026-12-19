import { describe, expect, it, vi } from 'vitest';
import { discoveryFixture, item } from '../test-support/discovery-fixture';
import { CancelToken } from '../util/cancel-token';
import { hashContent } from '../util/content-hash';
import { NetworkError } from '../util/network-error';
import { SyncScheduler } from './sync-scheduler';

const listed = (requests: { url: string }[]) => requests.flatMap(request => {
  const url = new URL(request.url);
  const parent = /^'([^']+)' in parents/.exec(url.searchParams.get('q') ?? '')?.[1];
  return parent ? [parent] : [];
});
const deferred = () => {
  let resolve!: () => void;
  return { promise: new Promise<void>(r => { resolve = r; }), resolve: () => resolve() };
};

describe('change feed through scoped discovery and durable storage', () => {
  it.each([false, true])('replays an applied edit after a failed cursor save (restart=%s)', async restart => {
    const note = item('NOTE', 'note.md');
    const f = await discoveryFixture([note]);
    f.replayable(); await f.scanner.scan();
    note.headRevisionId = 'r2';
    f.changes([note]); f.setRemoteText(note.id, 'updated bytes');
    const save = vi.spyOn(f.checkpoints.cursor, 'save').mockRejectedValueOnce(new Error('cursor save failed'));
    await expect(f.scanner.scan()).rejects.toThrow('cursor save failed');
    expect(f.files.get('note.md')).toBe('updated bytes');
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesToken: '0', inventoryVerifiedAt: 0 });
    const disk = await f.restart();
    expect(disk.index.get('note.md')).toMatchObject({ headRevisionId: 'r2', syncedHash: hashContent('updated bytes') });
    save.mockRestore(); f.requests.length = 0; f.time(30_000);
    await (restart ? disk : f).scanner.scan();
    expect(listed(f.requests)).toEqual([]);
    expect(f.requests.some(request => request.url.includes('alt=media'))).toBe(false);
    expect(f.files.get('note.md')).toBe('updated bytes');
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesToken: '1', pendingChanges: [] });
  });

  it.each([false, true])('holds the cursor when a deferred edit cannot be saved (restart=%s)', async restart => {
    const note = item('NOTE', 'note.md');
    const f = await discoveryFixture([note]);
    f.replayable(); await f.scanner.scan();
    note.headRevisionId = 'r2';
    f.pendingLocal.add('note.md'); f.changes([note]); f.setRemoteText(note.id, 'remote bytes');
    const save = vi.spyOn(f.checkpoints.cursor, 'save').mockRejectedValueOnce(new Error('deferred save failed'));
    await expect(f.scanner.scan()).rejects.toThrow('deferred save failed');
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesToken: '0', pendingChanges: [] });
    expect(f.files.get('note.md')).toBe('downloaded note');
    save.mockRestore(); f.pendingLocal.clear(); f.time(30_000);
    const resumed = restart ? await f.restart() : f;
    await resumed.scanner.scan();
    const disk = await f.restart();
    expect(disk.index.get('note.md')).toMatchObject({ driveId: note.id, headRevisionId: 'r2', syncedHash: hashContent('remote bytes') });
    expect(f.files.get('note.md')).toBe('remote bytes');
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesToken: '1', pendingChanges: [] });
  });

  it('recovers pending local work and polls the saved cursor without listing folders after a restart', async () => {
    const f = await discoveryFixture([item('DIR', 'dir', 'ROOT', true), item('NOTE', 'note.md', 'DIR')]);
    f.replayable();
    f.changes([]);
    await f.scanner.scan();
    f.time(60_000);
    f.requests.length = 0;
    const restarted = await f.restart();
    const push = { flushPending: vi.fn(async () => {}), pushDirty: vi.fn(async () => {}) };
    const flushDeletes = vi.fn(async () => {});
    const scheduler = new SyncScheduler({
      push, flushDeletes, pull: { refreshFile: async () => {} },
      getOpenPaths: () => [], isSynced: () => false, isOnline: () => true,
      fullScan: () => restarted.scanner.scan(),
    });
    f.before(async () => {
      expect(flushDeletes).toHaveBeenCalledOnce();
      expect(push.flushPending).toHaveBeenCalledOnce();
      expect(push.pushDirty).toHaveBeenCalledOnce();
    });
    await scheduler.tick();
    expect(restarted.scanner.pendingIssue()).toBeUndefined();
    expect(f.reasons).toEqual(['startup']);
    expect(f.requests.map(request => {
      const url = new URL(request.url);
      return [url.pathname, url.searchParams.get('pageToken')];
    })).toEqual([['/drive/v3/changes', '1']]);
  });

  it('uses the saved cursor and scans only the changed subtree after a restart', async () => {
    const f = await discoveryFixture([item('DIR', 'dir', 'ROOT', true), item('OTHERDIR', 'other', 'ROOT', true)]);
    f.replayable();
    await f.scanner.scan();
    const added = item('NOTE', 'note.md', 'DIR');
    f.add(added);
    f.changes([added]);
    f.time(120_000);
    f.requests.length = 0;
    const restarted = await f.restart();
    await restarted.scanner.scan();
    expect(f.reasons).toEqual(['startup', 'driveChanged']);
    expect(listed(f.requests)).toEqual(['DIR']);
    expect(f.files.get('dir/note.md')).toBe('downloaded note');
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesToken: '1', inventoryVerifiedAt: 0 });
  });

  it('rebuilds the inventory if the saved cursor has no verification timestamp', async () => {
    const f = await discoveryFixture([item('NOTE', 'note.md')]);
    f.replayable();
    await f.scanner.scan();
    await f.checkpoints.cursor.save({ changesToken: '0', changesRootId: 'ROOT' });
    f.time(60_000);
    f.requests.length = 0;
    const upgraded = await f.restart();
    await upgraded.scanner.scan();
    expect(listed(f.requests)).toEqual(['ROOT']);
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesToken: '0', inventoryVerifiedAt: 60_000 });
  });

  it('can restart safely if working-folder cleanup starts before a new root is saved', async () => {
    const f = await discoveryFixture([item('NOTE', 'note.md')]);
    f.replayable();
    await f.scanner.scan();
    await f.remote.invalidateInventory();
    expect((await f.checkpoints.cursor.load()).inventoryVerifiedAt).toBeUndefined();
    const restarted = await f.restart();
    f.requests.length = 0;
    await restarted.scanner.scan();
    expect(listed(f.requests)).toEqual(['ROOT']);
  });

  it('uses the saved checkpoint on the restart after a complete unbound cursor recovery', async () => {
    const note = item('NOTE', 'note.md', 'DIR');
    const f = await discoveryFixture([item('DIR', 'dir', 'ROOT', true), note]);
    f.replayable();
    f.changes([]);
    await f.scanner.scan();
    // Older installations recorded a cursor and index without a folder binding.
    await f.checkpoints.cursor.save({ changesToken: '0' });

    f.time(60_000);
    f.requests.length = 0;
    const recovering = await f.restart();
    const progress = vi.fn();
    await recovering.scanner.scan(progress);
    expect(progress).toHaveBeenCalledWith({ stage: 'newCursor', reason: 'unbound' });
    expect(listed(f.requests)).toEqual(['ROOT', 'DIR']);
    expect(await f.checkpoints.cursor.load()).toMatchObject({
      changesToken: '1', changesRootId: 'ROOT', inventoryVerifiedAt: 60_000,
    });

    f.time(61_000);
    f.requests.length = 0;
    const relaunched = await f.restart();
    const restartedProgress = vi.fn();
    await relaunched.scanner.scan(restartedProgress);
    expect(restartedProgress).not.toHaveBeenCalledWith({ stage: 'newCursor', reason: 'unbound' });
    expect(f.requests.map(request => {
      const url = new URL(request.url);
      return [url.pathname, url.searchParams.get('pageToken')];
    })).toEqual([['/drive/v3/changes', '1']]);
    expect(relaunched.index.get('dir/note.md')?.driveId).toBe(note.id);
    expect(f.files.get('dir/note.md')).toBe('downloaded note');
  });

  it('reports completed metadata reads and the current request during cursor recovery', async () => {
    const f = await discoveryFixture([item('folder-one', 'one', 'ROOT', true), item('folder-two', 'two', 'ROOT', true)]);
    f.replayable();
    await f.scanner.scan();
    f.rejectToken('0');
    f.changes([]);
    const reached = deferred();
    const release = deferred();
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/folder-two') && url.searchParams.get('fields') === 'trashed,parents,name,mimeType') {
        reached.resolve();
        await release.promise;
      }
    });

    const restarted = await f.restart();
    const report = vi.fn();
    const scan = restarted.scanner.scan(report);
    await reached.promise;
    try {
      expect(report).toHaveBeenCalledWith(expect.objectContaining({
        stage: 'reconcileTracked', done: 1, total: 2, current: 'two', available: 1, unavailable: 0,
      }));
      expect(report.mock.lastCall?.[0]).toMatchObject({
        stage: 'request', request: {
          endpoint: 'GET /drive/v3/files/{fileId}', fields: 'trashed,parents,name,mimeType', phase: 'waiting',
        },
      });
      expect((await f.checkpoints.cursor.load()).changesToken).toBe('0');
    } finally {
      release.resolve();
      await scan;
    }
    expect(report).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'reconcileTracked', done: 2, total: 2, available: 2, unavailable: 0,
    }));
    expect(report).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'applyChanges', done: 2, total: 2,
    }));
    expect(report).toHaveBeenLastCalledWith({ stage: 'localSweep', done: 2 });
  });

  it('reports a child’s new path and its pending revision request after applying a parent move', async () => {
    const parent = item('moved-parent', 'old', 'ROOT', true);
    const child = item('moved-child', 'note.md', parent.id);
    const f = await discoveryFixture([parent, child]);
    f.replayable();
    await f.scanner.scan();

    parent.name = 'new';
    child.headRevisionId = 'r2';
    f.setRemoteText(child.id, 'updated note');
    f.changes([child, parent]);
    const entered = deferred();
    const release = deferred();
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/moved-child') && url.searchParams.get('fields') === 'headRevisionId,modifiedTime,md5Checksum') {
        entered.resolve();
        await release.promise;
      }
    });
    const restarted = await f.restart();
    const report = vi.fn();
    const scan = restarted.scanner.scan(report);
    await entered.promise;
    try {
      expect(report).toHaveBeenCalledWith(expect.objectContaining({
        stage: 'applyChanges', done: 1, total: 2, current: 'new/note.md',
      }));
      expect(report.mock.lastCall?.[0]).toMatchObject({
        stage: 'request', request: {
          endpoint: 'GET /drive/v3/files/{fileId}', fields: 'headRevisionId,modifiedTime,md5Checksum', phase: 'waiting',
        },
      });
      expect((await f.checkpoints.cursor.load()).changesToken).toBe('0');
    } finally {
      release.resolve();
      await scan;
    }
    expect(f.files.get('new/note.md')).toBe('updated note');
  });

  it.each(['partial feed entry', 'discovery projection'] as const)('shows the pending metadata read for a %s', async scenario => {
    const note = item('tracked-note', 'tracked.md');
    const f = await discoveryFixture([note]);
    f.replayable();
    await f.scanner.scan();
    if (scenario === 'partial feed entry') f.changes([{ id: note.id }]);
    const entered = deferred();
    const release = deferred();
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/tracked-note') && url.searchParams.get('fields') === 'trashed,parents,name,mimeType') {
        entered.resolve();
        await release.promise;
      }
    });

    const restarted = await f.restart();
    const report = vi.fn();
    const scan = restarted.remote.scan({
      valid: () => true, onProgress: report, inventoryDue: scenario === 'discovery projection',
      discover: async (_targets, _recovery, hooks) => {
        if (scenario === 'discovery projection') await hooks?.reconcileProjections?.([note.id]);
      },
    });
    await entered.promise;
    try {
      expect(report.mock.lastCall?.[0]).toMatchObject({
        stage: 'request', request: { endpoint: 'GET /drive/v3/files/{fileId}', phase: 'waiting' },
      });
    } finally {
      release.resolve();
      await scan;
    }
    expect(restarted.index.get('tracked.md')?.driveId).toBe(note.id);
  });

  it('keeps the saved cursor across a failed recovery and replays a creation after its parent was listed', async () => {
    const changed = item('EDIT', 'edit.md');
    const gone = item('GONE', 'gone.md');
    const f = await discoveryFixture([changed, gone, item('DIR', 'dir', 'ROOT', true)]);
    f.replayable();
    await f.scanner.scan();
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesToken: '0', changesRootId: 'ROOT' });

    // These changes predate the next usable cursor and must be found by reconciliation.
    changed.headRevisionId = 'r2';
    f.setRemoteText('EDIT', 'updated before recovery');
    f.metas.delete(gone.id);
    f.changes([]);
    f.rejectToken('0');
    f.before(async request => {
      if (listed([request]).includes('DIR')) throw new Error('Drive folder page failed');
    });
    await expect(f.scanner.scan()).rejects.toThrow('folder page failed');
    expect(f.reasons).toEqual(['startup', 'recovery']);
    expect(f.scanner.pendingIssue()?.message).toContain('page failed');
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('0');

    const restarted = await f.restart();
    let added = false;
    f.before(async request => {
      if (listed([request]).includes('DIR') && !added) {
        added = true; // the ROOT listing has finished
        const note = item('LATE', 'late.md');
        f.add(note);
        f.setRemoteText(note.id, 'arrived during inventory');
        f.changes([note]);
      }
    });
    await restarted.scanner.scan();
    expect(f.files.get('edit.md')).toBe('updated before recovery');
    expect(f.deleted.get('gone.md')).toBe('downloaded note');
    expect(f.files.get('late.md')).toBe('arrived during inventory');
    const restored = await f.restart();
    expect(restored.index.get('edit.md')).toMatchObject({
      driveId: 'EDIT', headRevisionId: 'r2', syncedHash: hashContent('updated before recovery'),
    });
    expect(restored.index.has('gone.md')).toBe(false);
    expect(restored.state.isSynced('gone.md')).toBe(false);
    expect(restored.index.get('late.md')).toMatchObject({
      driveId: 'LATE', hydrated: true, syncedHash: hashContent('arrived during inventory'),
    });
    expect(restored.state.isSynced('late.md')).toBe(true);
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesToken: '2', changesRootId: 'ROOT' });
  });

  it('retains the pre-inventory reference if replay is interrupted after promoting it', async () => {
    const f = await discoveryFixture([item('DIR', 'dir', 'ROOT', true)]);
    f.replayable(); await f.scanner.scan();
    f.changes([]); f.rejectToken('0');
    let replay = false;
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/changes') && url.searchParams.get('pageToken') === '1') {
        if (replay) throw new NetworkError('connection lost before replay');
        replay = true;
      }
      if (listed([request]).includes('DIR')) {
        const late = item('LATE', 'late.md');
        f.add(late);
        f.changes([late]);
      }
    });
    await expect(f.scanner.scan()).rejects.toThrow('before replay');
    expect(f.files.has('late.md')).toBe(false);
    const checkpoint = await f.checkpoints.cursor.load();
    expect(checkpoint.changesToken).toBe('1');
    expect(checkpoint.inventoryVerifiedAt).toBeUndefined();

    f.before(async () => {});
    const restarted = await f.restart();
    await restarted.scanner.scan();
    expect(f.files.get('late.md')).toBe('downloaded note');
    expect(restarted.index.get('late.md')?.driveId).toBe('LATE');
    expect(restarted.state.isSynced('late.md')).toBe(true);
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('2');
  });

  it.each([401, 403, 429, 503])('keeps HTTP %s visible, preserves the cursor and retries without inventory', async status => {
    const f = await discoveryFixture([item('NOTE', 'note.md')]);
    f.replayable(); await f.scanner.scan(); f.requests.length = 0;
    f.failChanges(status);
    await expect(f.scanner.scan()).rejects.toThrow(String(status));
    f.time(15_000); await expect(f.scanner.scan()).rejects.toThrow(String(status));
    expect(f.requests).toHaveLength(1);
    f.time(30_000); await expect(f.scanner.scan()).rejects.toThrow(String(status));
    f.time(60_000); await expect(f.scanner.scan()).rejects.toThrow(String(status));
    expect(f.requests).toHaveLength(2);
    expect(f.reasons).toEqual(['startup']);
    expect(f.scanner.pendingIssue()?.message).toContain(String(status));
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('0');
    f.failChanges(200); f.time(90_000); await f.scanner.scan();
    expect(f.scanner.pendingIssue()).toBeUndefined();
    expect(listed(f.requests)).toEqual([]);
    expect(f.files.get('note.md')).toBe('downloaded note');
  });

  it('does not inventory repeatedly if Drive also rejects every fresh reference', async () => {
    const f = await discoveryFixture([item('NOTE', 'note.md')]);
    f.replayable(); await f.scanner.scan(); f.requests.length = 0;
    f.failChanges(410);
    await expect(f.scanner.scan()).rejects.toThrow('410');
    expect(f.requests).toHaveLength(3); // old cursor, fresh reference, fresh reference probe
    f.time(15_000); await expect(f.scanner.scan()).rejects.toThrow('410');
    expect(f.requests).toHaveLength(3);
    f.time(30_000); await expect(f.scanner.scan()).rejects.toThrow('410');
    expect(f.requests).toHaveLength(6);
    expect(listed(f.requests)).toEqual([]);
    expect(f.reasons).toEqual(['startup']);
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('0');
  });

  it.each(['cancel', 'switch'] as const)('drains recovery when the user chooses to %s without promoting the cursor', async action => {
    const f = await discoveryFixture([item('DIR', 'dir', 'ROOT', true), item('BASE', 'base.md')]);
    f.replayable(); await f.scanner.scan();
    f.changes([]); f.rejectToken('0');
    const late = item('LATE', 'late.md', 'DIR');
    f.add(late);
    const reached = deferred();
    const release = deferred();
    f.before(async request => {
      if (listed([request]).includes('DIR')) { reached.resolve(); await release.promise; }
    });
    const cancel = new CancelToken();
    const outcome = f.scanner.manual(cancel).catch(error => error as unknown);
    await reached.promise;
    if (action === 'cancel') cancel.cancel();
    else f.changeRoot();
    release.resolve();
    expect(await outcome).toBeInstanceOf(Error);
    await f.sync.whenIdle();
    expect(f.files.has('dir/late.md')).toBe(false);
    expect(f.files.get('base.md')).toBe('downloaded note');
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesToken: '0', changesRootId: 'ROOT' });
  });

  it('targets a partial folder and a moved-in subtree while keeping attachments on demand', async () => {
    const dir = item('DIR', 'dir', 'ROOT', true);
    const note = item('EDIT', 'edit.md', 'DIR');
    const pdf = { ...item('PDF', 'doc.pdf', 'DIR'), mimeType: 'application/pdf' };
    const f = await discoveryFixture([dir, note, pdf, item('OTHERDIR', 'other', 'ROOT', true)]);
    f.replayable(); await f.scanner.scan(); f.requests.length = 0;
    const movedIn = item('NEWF', 'moved-in', 'DIR', true);
    const nested = item('NEWN', 'new.md', movedIn.id);
    f.add(movedIn); f.add(nested); f.add({ ...item('NEWPDF', 'new.pdf', movedIn.id), mimeType: 'application/pdf' });
    f.changes([movedIn]); // The provider did not emit a separate change for each descendant.
    await f.scanner.scan();
    expect(listed(f.requests)).toEqual(['DIR', 'NEWF']);
    expect(f.reasons).toEqual(['startup', 'driveChanged']);
    expect(f.state.folderState('dir')).toBe('partial');
    expect(f.state.folderState('dir/moved-in')).toBe('partial');
    expect(f.files.has('dir/doc.pdf')).toBe(false);
    expect(f.index.has('dir/moved-in/new.pdf')).toBe(false);
    expect(f.files.get('dir/moved-in/new.md')).toBe('downloaded note');
    const restored = await f.restart();
    expect(restored.index.get('dir/moved-in/new.md')).toMatchObject({
      driveId: nested.id, headRevisionId: 'r', hydrated: true, syncedHash: hashContent('downloaded note'),
    });
    expect(restored.state.isSynced('dir/moved-in/new.md')).toBe(true);
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('1');
  });

  it('pulls one tracked edit and handles its revision echo without listing a folder or rewriting an offline edit', async () => {
    const note = item('NOTE', 'note.md', 'DIR');
    const f = await discoveryFixture([item('DIR', 'dir', 'ROOT', true), note]);
    f.replayable(); await f.scanner.scan(); f.requests.length = 0;
    note.headRevisionId = 'r2';
    f.setRemoteText(note.id, 'new revision');
    f.changes([note]);
    await f.scanner.scan();
    expect(f.files.get('dir/note.md')).toBe('new revision');
    expect(f.requests.filter(r => r.url.includes('alt=media'))).toHaveLength(1);
    f.files.set('dir/note.md', 'offline edit');
    f.requests.length = 0;
    f.changes([{ ...note, mimeType: 'text/plain' }]); // Drive's multipart upload echo
    await f.scanner.scan();
    expect(f.requests).toHaveLength(1); // The feed already identifies the synced content revision.
    expect(listed(f.requests)).toEqual([]);
    expect(f.requests.some(r => r.url.includes('alt=media'))).toBe(false);
    expect(f.files.get('dir/note.md')).toBe('offline edit');
    const restored = await f.restart();
    expect(restored.index.get('dir/note.md')).toMatchObject({ driveId: 'NOTE', headRevisionId: 'r2', syncedHash: hashContent('new revision') });
    expect(restored.state.isSynced('dir/note.md')).toBe(true);
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('2');
  });

  it.each([false, true])('refreshes a deferred matching revision after restart (repeated echo=%s)', async repeatedEcho => {
    const note = item('NOTE', 'note.md');
    const f = await discoveryFixture([note]);
    f.replayable(); await f.scanner.scan();
    f.pendingLocal.add('note.md'); f.changes([note]);
    await expect(f.scanner.scan()).rejects.toThrow('Remote edit will retry');
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesToken: '1', pendingChanges: [expect.objectContaining({ fileId: note.id })] });
    f.pendingLocal.clear(); note.headRevisionId = 'r2';
    f.setRemoteText(note.id, 'newer remote bytes'); // No new event. The deferred item requires a live retry.
    if (repeatedEcho) f.changes([{ ...note, headRevisionId: 'r' }]);
    f.requests.length = 0;
    const disk = await f.restart();
    await disk.scanner.scan();
    expect(f.files.get('note.md')).toBe('newer remote bytes');
    expect(disk.index.get('note.md')).toMatchObject({ headRevisionId: 'r2', syncedHash: hashContent('newer remote bytes') });
    expect(await f.checkpoints.cursor.load()).toMatchObject({ pendingChanges: [] });
    expect(f.requests.some(request => request.url.includes('alt=media'))).toBe(true);
  });

  it('validates a matching-revision rename before moving the local file', async () => {
    const note = item('NOTE', 'before.md');
    const f = await discoveryFixture([note]);
    f.replayable(); await f.scanner.scan();
    note.name = 'after.md'; f.changes([note]); f.requests.length = 0;
    let validated = false;
    f.before(async request => {
      const url = new URL(request.url);
      if (!validated && url.pathname.endsWith('/files/NOTE') && url.searchParams.get('fields')?.includes('parents')) {
        expect(f.files.has('before.md')).toBe(true);
        expect(f.files.has('after.md')).toBe(false);
        validated = true;
      }
    });
    await f.scanner.scan();
    expect(validated).toBe(true);
    expect(f.requests.some(request => new URL(request.url).searchParams.get('fields') === 'headRevisionId,modifiedTime,md5Checksum')).toBe(false);
    expect(f.requests.some(request => request.url.includes('/files/NOTE'))).toBe(true);
    expect(f.files.has('before.md')).toBe(false);
    expect(f.files.get('after.md')).toBe('downloaded note');
    const disk = await f.restart();
    expect(disk.index.get('after.md')).toMatchObject({ driveId: note.id, headRevisionId: 'r' });
    expect(disk.state.isSynced('after.md')).toBe(true);
  });

  it.each(['changed', 'missing', 'partial'] as const)('reads fresh content metadata for a %s feed hint', async hint => {
    const note = item('NOTE', 'note.md');
    const f = await discoveryFixture([note]);
    f.replayable(); await f.scanner.scan();
    note.headRevisionId = 'r3'; f.setRemoteText(note.id, 'latest remote content');
    f.changes([{ ...note, headRevisionId: hint === 'changed' ? 'r2' : hint === 'partial' ? 'r' : undefined,
      parents: hint === 'partial' ? undefined : note.parents }]);
    f.requests.length = 0;
    await f.scanner.scan();
    expect(f.requests.some(request => new URL(request.url).searchParams.get('fields') === 'headRevisionId,modifiedTime,md5Checksum')).toBe(true);
    expect(f.requests.filter(request => request.url.includes('alt=media'))).toHaveLength(1);
    expect(f.files.get('note.md')).toBe('latest remote content');
    const disk = await f.restart();
    expect(disk.index.get('note.md')).toMatchObject({ headRevisionId: 'r3', syncedHash: hashContent('latest remote content') });
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesToken: '1', pendingChanges: [] });
  });

  it('rejects an out-of-root rename even when its feed revision matches', async () => {
    const note = item('NOTE', 'before.md');
    const f = await discoveryFixture([note]);
    f.replayable(); await f.scanner.scan();
    note.name = 'after.md'; f.changes([note]); f.requests.length = 0;
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/files/NOTE')) note.parents = ['OUTSIDE'];
    });
    await expect(f.scanner.scan()).rejects.toThrow('Drive item moved, was renamed, or changed type during discovery');
    expect(f.files.get('before.md')).toBe('downloaded note');
    expect(f.files.has('after.md')).toBe(false);
    expect(f.requests.some(request => request.url.includes('alt=media'))).toBe(false);
    const disk = await f.restart();
    expect(disk.index.get('before.md')?.driveId).toBe(note.id);
    expect(await f.checkpoints.cursor.load()).toMatchObject({ pendingChanges: [expect.objectContaining({ fileId: note.id })] });
  });
  it('coalesces an incomplete folder event and a shallow child target, preserving the full ancestor', async () => {
    const parent = item('TOP', 'top', 'ROOT', true);
    const child = item('CHILD', 'child', parent.id, true);
    const existing = item('DEEP', 'deep', child.id, true);
    const f = await discoveryFixture([parent, child, existing]);
    f.replayable(); await f.scanner.scan(); f.requests.length = 0;
    expect(f.state.folderState('top')).toBe('checked');
    const newNote = item('NEW', 'new.md', child.id);
    const descendant = item('MISSED', 'already-there.md', existing.id);
    f.add(newNote); f.add(descendant);
    f.changes([{ id: child.id, name: child.name, parents: child.parents }, newNote]);
    await f.scanner.scan();
    expect(listed(f.requests)).toEqual(['TOP', 'CHILD', 'DEEP']);
    expect(f.files.get('top/child/deep/already-there.md')).toBe('downloaded note');
    expect(f.index.get('top/child/deep/already-there.md')?.driveId).toBe(descendant.id);
    expect(f.state.folderState('top')).toBe('checked');

    const next = item('NEXT', 'another.md', child.id);
    f.add(next); f.changes([next]); f.requests.length = 0;
    await f.scanner.scan();
    expect(listed(f.requests)).toEqual(['CHILD']);
    expect((await f.restart()).state.folderState('top')).toBe('checked');
  });

  it('keeps an incomplete targeted listing replayable until Drive returns the entire folder', async () => {
    const f = await discoveryFixture([item('DIR', 'dir', 'ROOT', true)]);
    f.replayable(); await f.scanner.scan();
    const note = item('NEW', 'new.md', 'DIR');
    f.add(note); f.changes([note]);
    f.incomplete.add('DIR');
    await expect(f.scanner.scan()).rejects.toThrow('incomplete folder listing');
    expect(f.files.has('dir/new.md')).toBe(false);
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('0');
    f.time(30_000); f.incomplete.clear(); f.requests.length = 0;
    await f.scanner.scan();
    expect(listed(f.requests)).toEqual(['DIR']);
    expect(f.files.get('dir/new.md')).toBe('downloaded note');
    expect((await f.restart()).index.get('dir/new.md')?.driveId).toBe(note.id);
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('1');
  });

  it.each([false, true])('checks a tracked absence from fresh metadata (folder tombstone: %s)', async tombstone => {
    const f = await discoveryFixture([]);
    f.replayable(); await f.scanner.scan();
    const dir = item('DIR', 'dir', 'ROOT', true);
    const note = item('NOTE', 'note.md', dir.id);
    f.add(dir); f.add(note);
    await f.engine.syncFile({ ...note, path: 'dir/note.md', isFolder: false, meta: note });
    expect(f.index.has('dir')).toBe(false);
    f.metas.delete(dir.id); f.metas.delete(note.id);
    f.requests.length = 0;
    if (tombstone) f.changes([{ id: dir.id, trashed: true }]);
    else f.time(3_600_000);
    await f.scanner.scan();
    expect(listed(f.requests)).toEqual(tombstone ? [] : ['ROOT']);
    expect(f.deleted.get('dir/note.md')).toBe('downloaded note');
    expect(f.files.has('dir/note.md')).toBe(false);
    const disk = await f.restart();
    expect(disk.index.has('dir/note.md')).toBe(false);
    expect(disk.state.isSynced('dir/note.md')).toBe(false);
    expect((await f.checkpoints.cursor.load()).changesToken).toBe(tombstone ? '1' : '0');
  });

  it('defers a remote edit behind a local upload and retries it after restart', async () => {
    const note = item('NOTE', 'note.md');
    const f = await discoveryFixture([note]);
    f.replayable(); await f.scanner.scan();
    f.pendingLocal.add('note.md');
    note.headRevisionId = 'r2';
    f.changes([note]); f.setRemoteText(note.id, 'remote edit');
    await expect(f.scanner.scan()).rejects.toThrow('Remote edit will retry');
    expect(f.files.get('note.md')).toBe('downloaded note');
    const saved = await f.checkpoints.cursor.load();
    expect(saved.changesToken).toBe('1');
    expect(saved.pendingChanges).toEqual([{ fileId: note.id, reason: 'Remote edit will retry after the local upload settles: note.md' }]);
    f.pendingLocal.clear(); f.requests.length = 0;
    const disk = await f.restart();
    await disk.scanner.scan();
    expect(f.files.get('note.md')).toBe('remote edit');
    expect(disk.index.get('note.md')).toMatchObject({ driveId: note.id, headRevisionId: 'r2', syncedHash: hashContent('remote edit') });
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesToken: '1', pendingChanges: [] });
  });

  it('keeps a missing vault tracked through cursor recovery pending explicit removal review', async () => {
    const notes = Array.from({ length: 11 }, (_, i) => item(`N${i}`, `n${i}.md`));
    const f = await discoveryFixture(notes);
    f.replayable(); await f.scanner.scan();
    for (const note of notes) f.metas.delete(note.id);
    f.changes([]); f.rejectToken('0');
    await expect(f.scanner.scan()).rejects.toThrow('Run Repair');
    expect(f.reasons).toEqual(['startup']);
    expect(f.files.size).toBe(notes.length);
    expect(f.deleted.size).toBe(0);
    const restored = await f.restart();
    expect(restored.index.paths()).toHaveLength(notes.length);
    expect(restored.state.allSynced()).toHaveLength(notes.length);
    const saved = await f.checkpoints.cursor.load();
    expect(saved.changesToken).toBe('0');
    expect(saved.pendingChanges).toContainEqual({
      fileId: 'N0', reason: 'Many tracked items disappeared from Drive. Run Repair to review the local removals.',
    });
  });

  it('recovers exact downloaded bytes after a failed hydration checkpoint without overwriting them', async () => {
    const note = item('NOTE', 'note.md');
    const f = await discoveryFixture([note]);
    f.replayable();
    const write = f.checkpoints.index.save;
    vi.spyOn(f.checkpoints.index, 'save').mockImplementation(async data => {
      if ((data.entries as Record<string, { hydrated: boolean }> | undefined)?.['note.md']?.hydrated) {
        throw new Error('could not persist hydration');
      }
      await write(data);
    });
    await expect(f.scanner.scan()).rejects.toThrow('could not persist hydration');
    expect(f.files.get('note.md')).toBe('downloaded note');
    expect(f.index.get('note.md')?.hydrated).toBe(false);
    vi.restoreAllMocks();
    const restored = await f.restart();
    await restored.scanner.scan();
    expect(restored.index.get('note.md')).toMatchObject({ driveId: note.id, hydrated: true, syncedHash: hashContent('downloaded note') });
    expect(restored.state.isSynced('note.md')).toBe(true);
  });

  it.each(['untouched', 'edited', 'emptied'] as const)(
    'recovers a Google-native link after an interrupted index commit (%s)',
    async localState => {
      const doc = { ...item('DOC', 'Budget'), mimeType: 'application/vnd.google-apps.spreadsheet' };
      const f = await discoveryFixture([doc]);
      f.replayable();
      const path = 'Budget.md';
      const save = f.checkpoints.index.save;
      const interrupt = vi.spyOn(f.checkpoints.index, 'save').mockImplementation(async data => {
        if ((data.entries as Record<string, { hydrated: boolean }> | undefined)?.[path]?.hydrated) {
          throw new Error('interrupted native link commit');
        }
        await save(data);
      });

      await expect(f.scanner.scan()).rejects.toThrow('interrupted native link commit');
      const original = f.files.get(path)!;
      expect(original).toContain('https://docs.google.com/spreadsheets/d/DOC/edit');
      interrupt.mockRestore();

      const text = localState === 'edited' ? original + '\nMy local budget notes\n'
        : localState === 'emptied' ? '' : original;
      f.files.set(path, text);
      const restarted = await f.restart();
      if (localState === 'untouched') {
        await restarted.scanner.scan();
      } else {
        await expect(restarted.scanner.scan()).rejects.toThrow('local edits');
        expect(f.files.get(path)).toBe(text);
        expect(restarted.state.isSynced(path)).toBe(false);
        expect(restarted.index.has(path)).toBe(false);
        expect((await f.checkpoints.cursor.load()).changesToken).toBeUndefined();
        f.files.set(path, original);
        const retry = await f.restart();
        await retry.scanner.scan();
      }
      expect(f.files.get(path)).toBe(original);
      const disk = await f.restart();
      expect(disk.index.get(path)).toMatchObject({
        driveId: doc.id, mimeType: doc.mimeType, hydrated: true, syncedHash: hashContent(original),
      });
      expect(disk.state.isSynced(path)).toBe(true);
      expect((await f.checkpoints.cursor.load()).changesToken).toBe('0');
      expect(f.requests.some(request => request.url.includes('alt=media') || request.method === 'POST')).toBe(false);
    },
  );

  it('writes no native link until its creation intent is durable', async () => {
    const doc = { ...item('DOC', 'Budget'), mimeType: 'application/vnd.google-apps.spreadsheet' };
    const f = await discoveryFixture([doc]);
    const fail = vi.spyOn(f.checkpoints.index, 'save').mockRejectedValueOnce(new Error('interrupted intent save'));
    await expect(f.scanner.scan()).rejects.toThrow('interrupted intent save');
    expect(f.files.has('Budget.md')).toBe(false);
    expect(f.index.pendingNativeLink('Budget.md')).toBeUndefined();

    fail.mockRestore();
    const restarted = await f.restart();
    await restarted.scanner.scan();
    expect(restarted.index.get('Budget.md')).toMatchObject({ driveId: doc.id, hydrated: true });
    expect(restarted.state.isSynced('Budget.md')).toBe(true);
  });

  it('leaves an edited pending link local if its Drive document disappears before restart', async () => {
    const doc = { ...item('DOC', 'Budget'), mimeType: 'application/vnd.google-apps.spreadsheet' };
    const f = await discoveryFixture([doc]);
    const save = f.checkpoints.index.save;
    const fail = vi.spyOn(f.checkpoints.index, 'save').mockImplementation(async data => {
      if (!data.pendingNativeLinks) throw new Error('interrupted native link commit');
      await save(data);
    });
    await expect(f.scanner.scan()).rejects.toThrow('interrupted native link commit');
    const edited = f.files.get('Budget.md')! + '\nPersonal notes\n';
    f.files.set('Budget.md', edited);
    f.metas.delete(doc.id);
    fail.mockRestore();
    f.requests.length = 0;

    const restarted = await f.restart();
    await restarted.scanner.scan();
    expect(f.files.get('Budget.md')).toBe(edited);
    expect(restarted.index.pendingNativeLink('Budget.md')?.driveId).toBe(doc.id);
    expect(restarted.index.has('Budget.md')).toBe(false);
    expect(restarted.state.isSynced('Budget.md')).toBe(false);
    expect(f.requests.some(request => request.method === 'POST')).toBe(false);
  });

  it.each([true, false])('reassigns an abandoned native-link path to a replacement item (native: %s)', async native => {
    const mimeType = 'application/vnd.google-apps.spreadsheet';
    const doc = { ...item('DOC', 'Budget'), mimeType };
    const f = await discoveryFixture([doc]);
    let checked = 0;
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/DOC') && url.searchParams.get('fields') === 'name,parents,mimeType,trashed'
        && ++checked === 2) throw new Error('interrupted before native link creation');
    });
    await expect(f.scanner.scan()).rejects.toThrow('interrupted before native link creation');
    expect(f.files.has('Budget.md')).toBe(false);
    expect((await f.restart()).index.pendingNativeLink('Budget.md')?.driveId).toBe(doc.id);

    f.before(async () => {});
    f.metas.delete(doc.id);
    f.add(native ? { ...item('NEW', 'Budget'), mimeType } : item('NEW', 'Budget.md'));
    const restarted = await f.restart();
    await restarted.scanner.scan();
    const content = f.files.get('Budget.md')!;
    if (native) expect(content).toContain('/NEW/edit');
    else expect(content).toBe('downloaded note');
    const disk = await f.restart();
    expect(disk.index.get('Budget.md')).toMatchObject({ driveId: 'NEW', hydrated: true, syncedHash: hashContent(content) });
    expect(disk.index.pendingNativeLink('Budget.md')).toBeUndefined();
    expect(disk.state.isSynced('Budget.md')).toBe(true);
  });

  it('creates no stub until its Drive identity has been saved durably', async () => {
    const f = await discoveryFixture([item('NOTE', 'note.md')]);
    f.replayable();
    const save = vi.spyOn(f.checkpoints.index, 'save').mockRejectedValueOnce(new Error('could not save stub identity'));
    await expect(f.scanner.scan()).rejects.toThrow('could not save stub identity');
    expect(f.files.has('note.md')).toBe(false);
    save.mockRestore();
    const restarted = await f.restart();
    await restarted.scanner.scan();
    expect(f.files.get('note.md')).toBe('downloaded note');
    expect(restarted.index.get('note.md')).toMatchObject({ driveId: 'NOTE', hydrated: true, syncedHash: hashContent('downloaded note') });
  });

  it('repairs a missed rename when hourly verification is due across a restart', async () => {
    const note = item('ID', 'before.md');
    const f = await discoveryFixture([note]);
    f.replayable(); await f.scanner.scan();
    note.name = 'after.md'; // no Changes event
    f.time(3_600_000);
    const restarted = await f.restart();
    await restarted.scanner.scan();
    expect(f.reasons).toEqual(['startup', 'scheduled']);
    expect(f.files.has('before.md')).toBe(false);
    expect(f.files.get('after.md')).toBe('downloaded note');
    const disk = await f.restart();
    expect(disk.index.get('after.md')).toMatchObject({ driveId: 'ID', syncedHash: hashContent('downloaded note') });
    expect(disk.index.has('before.md')).toBe(false);
    expect(disk.state.isSynced('after.md')).toBe(true);
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('0');
  });

  it('reconciles a folder-only rename of an unindexed ancestor without creating a second file identity', async () => {
    const f = await discoveryFixture([]);
    f.replayable(); await f.scanner.scan(); f.requests.length = 0;
    const dir = item('DIR', 'old', 'ROOT', true);
    const note = item('NOTE', 'note.md', dir.id);
    f.add(dir); f.add(note);
    await f.engine.syncFile({ ...note, path: 'old/note.md', isFolder: false, meta: note });
    expect(f.index.has('old')).toBe(false);
    dir.name = 'new';
    f.changes([{ id: dir.id, name: dir.name, parents: dir.parents }]);
    await f.scanner.scan();
    expect(listed(f.requests)).toEqual(['ROOT', 'DIR']);
    expect(f.files.has('old/note.md')).toBe(false);
    expect(f.files.get('new/note.md')).toBe('downloaded note');
    const disk = await f.restart();
    expect(disk.index.get('new/note.md')).toMatchObject({ driveId: 'NOTE', syncedHash: hashContent('downloaded note') });
    expect(disk.index.has('old/note.md')).toBe(false);
    expect(disk.state.isSynced('new/note.md')).toBe(true);
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('1');
  });

  it('resolves a tracked move reported with a parent and no name', async () => {
    const note = item('NOTE', 'note.md', 'SOURCE');
    const f = await discoveryFixture([item('SOURCE', 'source', 'ROOT', true), item('TARGET', 'target', 'ROOT', true), note]);
    f.replayable(); await f.scanner.scan(); f.requests.length = 0;
    note.parents = ['TARGET'];
    f.changes([{ id: note.id, parents: note.parents }]);
    await f.scanner.scan();
    expect(listed(f.requests)).toEqual(['TARGET']);
    expect(f.files.has('source/note.md')).toBe(false);
    expect(f.files.get('target/note.md')).toBe('downloaded note');
    expect((await f.restart()).index.get('target/note.md')).toMatchObject({ driveId: 'NOTE', hydrated: true });
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('1');
  });

  it('finishes a recursively selected branch before a deeper shallow target can mask its children', async () => {
    const tree = [item('A', 'a', 'ROOT', true), item('B', 'b', 'A', true), item('C', 'c', 'B', true)];
    const f = await discoveryFixture(tree);
    f.replayable(); await f.scanner.scan(); f.requests.length = 0;
    const subfolder = item('D', 'd', 'C', true);
    f.add(subfolder); f.add(item('RESULT', 'nested.md', 'D'));
    const direct = item('DIRECT', 'direct.md', 'C');
    f.add(direct); f.changes([tree[0], direct]);
    await f.scanner.scan();
    expect(listed(f.requests)).toEqual(['ROOT', 'A', 'B', 'C', 'D']);
    expect(f.files.get('a/b/c/d/nested.md')).toBe('downloaded note');
    expect((await f.restart()).index.get('a/b/c/d/nested.md')).toMatchObject({ driveId: 'RESULT', hydrated: true });
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('1');
  });

  it('keeps a local copy when a removed Drive item reappears before trash', async () => {
    const note = item('NOTE', 'note.md');
    const f = await discoveryFixture([note]);
    f.replayable(); await f.scanner.scan(); f.requests.length = 0;
    f.changes([{ id: note.id, trashed: true }]);
    await expect(f.scanner.scan()).rejects.toThrow('Drive item is present again');
    expect(f.files.get('note.md')).toBe('downloaded note');
    expect(f.deleted.size).toBe(0);
    expect(listed(f.requests)).toEqual([]);
    expect((await f.restart()).index.get('note.md')?.driveId).toBe(note.id);
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('1');
  });

});
