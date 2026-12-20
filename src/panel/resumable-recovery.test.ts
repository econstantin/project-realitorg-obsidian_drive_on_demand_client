import { describe, expect, it, vi } from 'vitest';
import { discoveryFixture, item } from '../test-support/discovery-fixture';
import { CancelToken, CancelledError } from '../util/cancel-token';
import { NetworkError } from '../util/network-error';
import { readRecoveryCheckpoint } from './recovery-checkpoint';

const listed = (requests: { url: string }[]) => requests.flatMap(request => {
  const url = new URL(request.url);
  const parent = /^'([^']+)' in parents/.exec(url.searchParams.get('q') ?? '')?.[1];
  return parent ? [parent] : [];
});

async function blockedInventory(name = 'good') {
  const duplicate = item('TWO', 'same.md', 'BAD');
  const f = await discoveryFixture([item('GOOD', name, 'ROOT', true), item('NOTE', 'note.md', 'GOOD'),
    item('BAD', 'bad', 'ROOT', true), item('ONE', 'same.md', 'BAD'), duplicate]);
  f.replayable();
  await expect(f.scanner.scan()).rejects.toThrow('Ambiguous Drive path');
  return { ...f, duplicate };
}

const metadataReads = (requests: { url: string }[]) => requests.flatMap(request => {
  const url = new URL(request.url);
  return url.searchParams.get('fields') === 'trashed,parents,name,mimeType' ? [url.pathname.split('/').at(-1)] : [];
});

describe('durable partial recovery', () => {
  it.each(['initial', 'scheduled', 'manual'])('retries only the failed folder after a failed %s inventory', async mode => {
    const f = await discoveryFixture([item('GOOD', 'good', 'ROOT', true), item('NOTE', 'note.md', 'GOOD')]);
    f.replayable();
    if (mode !== 'initial') await f.scanner.scan();
    const bad = item('BAD', 'bad', 'ROOT', true);
    f.add(bad); f.add(item('ONE', 'same.md', 'BAD')); f.add(item('TWO', 'same.md', 'BAD'));
    if (mode !== 'initial') f.changes([bad]);
    f.time(3_600_000);
    await expect(mode === 'manual' ? f.scanner.manual(new CancelToken()) : f.scanner.scan()).rejects.toThrow('Ambiguous Drive path');
    const checkpoint = await f.checkpoints.cursor.load();
    expect(checkpoint.inventoryVerifiedAt).toBe(mode === 'initial' ? undefined : 0);
    for (let attempt = 0; attempt < 2; attempt++) {
      f.requests.length = 0;
      const restarted = await f.restart();
      await expect(restarted.scanner.scan()).rejects.toThrow('Ambiguous Drive path');
      expect(listed(f.requests)).toEqual(['BAD']);
      expect(f.requests.filter(request => new URL(request.url).searchParams.get('alt') === 'media')).toHaveLength(0);
      expect((await f.checkpoints.cursor.load()).inventoryVerifiedAt).toBe(checkpoint.inventoryVerifiedAt);
    }
  });
  it('preserves completed folders across restart, retries the failed folder and catches up new files', async () => {
    const duplicate = item('DUP2', 'same.md', 'BAD');
    const f = await discoveryFixture([
      item('GOOD', 'good', 'ROOT', true), item('NOTE', 'note.md', 'GOOD'),
      item('BAD', 'bad', 'ROOT', true), item('DUP1', 'same.md', 'BAD'), duplicate,
    ]);
    f.replayable();
    await expect(f.scanner.scan()).rejects.toThrow('Ambiguous Drive path');
    expect(f.files.get('good/note.md')).toBe('downloaded note');
    expect((await f.checkpoints.cursor.load()).changesToken).toBeUndefined();
    expect((await f.checkpoints.cursor.load()).inventoryVerifiedAt).toBeUndefined();

    // A change outside the failed folder must invalidate that folder's saved
    // receipt, while the unchanged root listing remains reusable.
    const added = item('NEW', 'new.md', 'GOOD'); f.add(added);
    duplicate.name = 'other.md'; f.changes([duplicate, added]);
    const restarted = await f.restart(); f.requests.length = 0;
    await restarted.scanner.scan();
    expect(listed(f.requests).sort()).toEqual(['BAD', 'GOOD']);
    expect(f.files.get('good/new.md')).toBe('downloaded note');
    expect(f.files.get('bad/same.md')).toBe('downloaded note');
    expect(f.files.get('bad/other.md')).toBe('downloaded note');
    expect(await f.checkpoints.cursor.load()).toMatchObject({ changesRootId: 'ROOT', changesToken: '1', inventoryVerifiedAt: 0 });
    const again = await f.restart(); f.requests.length = 0;
    await again.scanner.scan(); expect(listed(f.requests)).toEqual([]);
  });

  it('keeps the completed metadata batch across a timeout and restarts from the remaining IDs', async () => {
    const f = await discoveryFixture(['A', 'B', 'C'].map(id => item(id, id, 'ROOT', true)));
    f.replayable();
    for (const id of ['A', 'B', 'C']) {
      f.folders.add(id);
      await f.index.set(id, { driveId: id, mimeType: 'application/vnd.google-apps.folder', isFolder: true, hydrated: true, pinned: true });
    }
    f.before(async request => {
      if (metadataReads([request]).includes('B')) throw new NetworkError('metadata timeout');
    });
    await expect(f.scanner.scan()).rejects.toThrow('metadata timeout');
    const saved = readRecoveryCheckpoint((await f.checkpoints.cursor.load()).recovery)!;
    expect(saved.metadata.map(change => change.fileId)).toEqual(['A']);
    expect((await f.checkpoints.cursor.load()).changesToken).toBeUndefined();
    f.before(async () => {}); f.requests.length = 0;
    const restarted = await f.restart(); await restarted.scanner.scan();
    expect(metadataReads(f.requests)).toEqual(['B', 'C']);
    expect(f.requests.some(request => request.url.includes('/startPageToken'))).toBe(false);
    expect((await f.checkpoints.cursor.load()).recovery).toBeUndefined();
  });

  it('does not repeat known-item reconciliation after a later folder failure', async () => {
    const f = await discoveryFixture([item('GOOD', 'good', 'ROOT', true), item('NOTE', 'note.md', 'GOOD')]);
    f.replayable(); await f.scanner.scan();
    await f.checkpoints.cursor.save({ changesToken: '0' }); // legacy unbound cursor
    f.add(item('BAD', 'bad', 'ROOT', true)); f.add(item('ONE', 'same.md', 'BAD')); f.add(item('TWO', 'same.md', 'BAD'));
    const recovering = await f.restart(); await expect(recovering.scanner.scan()).rejects.toThrow('Ambiguous Drive path');
    f.requests.length = 0;
    const resumed = await f.restart(); await expect(resumed.scanner.scan()).rejects.toThrow('Ambiguous Drive path');
    expect(metadataReads(f.requests)).toEqual([]);
    expect(listed(f.requests)).toEqual(['BAD']);
  });

  it.each(['transport', 'tracked error'])('retains completed tracked-file verification after a %s failure', async failure => {
    const f = await discoveryFixture(['A', 'B', 'C'].map(id => item(id, `${id}.md`)));
    f.replayable(); await f.scanner.scan();
    await f.checkpoints.cursor.save({ changesToken: '0' });
    if (failure === 'tracked error') f.metas.get('B')!.name = 'unsafe/name.md';
    f.before(async request => {
      const url = new URL(request.url);
      if (failure === 'transport' && url.pathname.endsWith('/B') && url.searchParams.get('fields') === 'headRevisionId,modifiedTime,md5Checksum') {
        throw new NetworkError('revision timeout');
      }
    });
    const recovering = await f.restart(); await expect(recovering.scanner.scan()).rejects.toThrow();
    expect(readRecoveryCheckpoint((await f.checkpoints.cursor.load()).recovery)?.applied).toEqual(failure === 'transport' ? ['A'] : ['A', 'C']);
    f.before(async () => {}); const resumed = await f.restart(); f.requests.length = 0;
    if (failure === 'transport') await resumed.scanner.scan();
    else await expect(resumed.scanner.scan()).rejects.toThrow('Unsafe Drive name');
    const revisions = f.requests.filter(request => new URL(request.url).searchParams.get('fields') === 'headRevisionId,modifiedTime,md5Checksum');
    expect(revisions.some(request => /\/A\?|\/C\?/.test(request.url))).toBe(failure === 'transport'); // C was not reached before the timeout.
    expect(revisions.some(request => /\/A\?/.test(request.url))).toBe(false);
    if (failure === 'tracked error') expect(revisions).toHaveLength(0);
  });

  it('revalidates a saved folder when its device file is missing', async () => {
    const f = await blockedInventory();
    f.files.delete('good/note.md'); f.duplicate.name = 'other.md'; f.changes([f.duplicate]);
    const resumed = await f.restart(); f.requests.length = 0;
    await resumed.scanner.scan();
    expect(f.files.get('good/note.md')).toBe('downloaded note');
    expect(listed(f.requests).sort()).toEqual(['BAD', 'GOOD']);
  });

  it('does not bypass changed local identities with a saved receipt', async () => {
    const f = await blockedInventory();
    await f.index.set('good/note.md', { ...f.index.get('good/note.md')!, driveId: 'DIFFERENT' });
    f.files.set('good/note.md', 'unrelated content');
    f.duplicate.name = 'other.md'; f.changes([f.duplicate]);
    const resumed = await f.restart();
    await expect(resumed.scanner.scan()).rejects.toThrow();
    expect(f.files.get('good/note.md')).toBe('unrelated content');
    expect((await f.checkpoints.cursor.load()).changesToken).toBeUndefined();
  });

  it.each(['NOTE', 'GOOD'])('does not bypass a pending deletion of %s with a saved receipt', async id => {
    const f = await blockedInventory();
    f.pendingDeletes.add(id); f.duplicate.name = 'other.md'; f.changes([f.duplicate]);
    const resumed = await f.restart(); f.requests.length = 0;
    await expect(resumed.scanner.scan()).rejects.toThrow('Deletion is pending');
    expect(f.files.get('good/note.md')).toBe('downloaded note');
    expect((await f.checkpoints.cursor.load()).changesToken).toBeUndefined();
    expect(f.requests.filter(request => request.url.includes('alt=media') && request.url.includes('/NOTE'))).toHaveLength(0);
  });

  it('invalidates completed tracked-file verification when the change feed reports a later edit', async () => {
    const f = await discoveryFixture([item('A', 'A.md'), item('B', 'B.md')]);
    f.replayable(); await f.scanner.scan(); await f.checkpoints.cursor.save({ changesToken: '0' });
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/B') && url.searchParams.get('fields') === 'headRevisionId,modifiedTime,md5Checksum') throw new NetworkError('revision timeout');
    });
    const recovering = await f.restart(); await expect(recovering.scanner.scan()).rejects.toThrow('revision timeout');
    expect(readRecoveryCheckpoint((await f.checkpoints.cursor.load()).recovery)?.applied).toEqual(['A']);
    const changed = f.metas.get('A')!; changed.headRevisionId = 'r2'; f.setRemoteText('A', 'new Drive content'); f.changes([changed]);
    f.before(async () => {}); const resumed = await f.restart(); f.requests.length = 0;
    await resumed.scanner.scan();
    expect(f.files.get('A.md')).toBe('new Drive content');
    expect(resumed.index.get('A.md')?.headRevisionId).toBe('r2');
    expect(f.requests.some(request => request.url.includes('/A?fields=headRevisionId'))).toBe(true);
  });

  it('retires a recovered item’s pending error before a later verification times out', async () => {
    const f = await discoveryFixture([item('A', 'A.md'), item('B', 'B.md')]);
    f.replayable(); await f.scanner.scan(); await f.checkpoints.cursor.save({ changesToken: '0' });
    f.pendingLocal.add('A.md');
    const first = await f.restart(); await expect(first.scanner.scan()).rejects.toThrow('local upload');
    expect((await f.checkpoints.cursor.load()).pendingChanges).toContainEqual(expect.objectContaining({ fileId: 'A' }));
    f.pendingLocal.clear(); f.changes([f.metas.get('B')!]);
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/B') && url.searchParams.get('fields') === 'headRevisionId,modifiedTime,md5Checksum') throw new NetworkError('later revision timeout');
    });
    const second = await f.restart(); await expect(second.scanner.scan()).rejects.toThrow('later revision timeout');
    const saved = await f.checkpoints.cursor.load();
    expect(readRecoveryCheckpoint(saved.recovery)?.applied).toEqual(['A']);
    expect(saved.pendingChanges).toEqual([]);
    f.before(async () => {}); const third = await f.restart(); f.requests.length = 0;
    await expect(third.scanner.scan()).resolves.toBeUndefined();
    expect(third.remote.pendingIssue()).toBeUndefined();
    expect((await f.checkpoints.cursor.load()).recovery).toBeUndefined();
    expect(f.requests.some(request => request.url.includes('/A?fields=headRevisionId'))).toBe(false);
  });

  it('retries an applied ID if an older journal still retains its pending error', async () => {
    const f = await discoveryFixture([item('A', 'A.md')]);
    f.replayable(); await f.scanner.scan(); await f.checkpoints.cursor.save({ changesToken: '0' });
    f.pendingLocal.add('A.md'); const first = await f.restart();
    await expect(first.scanner.scan()).rejects.toThrow('local upload');
    const saved = await f.checkpoints.cursor.load(); const recovery = readRecoveryCheckpoint(saved.recovery)!;
    recovery.applied = ['A']; // Simulate an interrupted older success/error ordering.
    await f.checkpoints.cursor.save({ ...saved, recovery }); f.pendingLocal.clear();
    const restarted = await f.restart(); await expect(restarted.scanner.scan()).resolves.toBeUndefined();
    expect(restarted.remote.pendingIssue()).toBeUndefined();
    expect((await f.checkpoints.cursor.load()).recovery).toBeUndefined();
  });

  it('does not checkpoint a recovered success if retiring its retry record fails', async () => {
    const f = await discoveryFixture([item('A', 'A.md')]);
    f.replayable(); await f.scanner.scan(); await f.checkpoints.cursor.save({ changesToken: '0' });
    f.pendingLocal.add('A.md'); const first = await f.restart();
    await expect(first.scanner.scan()).rejects.toThrow('local upload'); f.pendingLocal.clear();
    const save = f.checkpoints.cursor.save;
    const write = vi.spyOn(f.checkpoints.cursor, 'save').mockImplementation(async data => {
      const journal = readRecoveryCheckpoint(data.recovery);
      if (journal && !journal.reconciled && Array.isArray(data.pendingChanges) && data.pendingChanges.length === 0) throw new Error('retry-store disk failure');
      await save(data);
    });
    const second = await f.restart(); await expect(second.scanner.scan()).rejects.toThrow('retry-store disk failure');
    const saved = await f.checkpoints.cursor.load();
    expect(readRecoveryCheckpoint(saved.recovery)?.applied).not.toContain('A');
    expect(saved.pendingChanges).toContainEqual(expect.objectContaining({ fileId: 'A' }));
    write.mockRestore(); const third = await f.restart(); await third.scanner.scan();
    expect(third.remote.pendingIssue()).toBeUndefined();
    expect(f.files.get('A.md')).toBe('downloaded note');
  });

  it('replays changes made after a completed folder was reused in the resumed pass', async () => {
    const f = await blockedInventory();
    f.duplicate.name = 'other.md'; f.changes([f.duplicate]);
    let added = false;
    f.before(async request => {
      if (!added && listed([request]).includes('BAD')) {
        added = true; const late = item('LATE', 'late.md', 'GOOD'); f.add(late); f.changes([late]);
      }
    });
    f.requests.length = 0;
    const restarted = await f.restart(); await restarted.scanner.scan();
    expect(listed(f.requests).sort()).toEqual(['BAD', 'GOOD']);
    expect(f.files.get('good/late.md')).toBe('downloaded note');
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('2');
    expect((await f.checkpoints.cursor.load()).recovery).toBeUndefined();
  });

  it('invalidates a completed parent when Drive supplies only a new file ID', async () => {
    const f = await blockedInventory();
    f.add(item('NEW', 'new.md', 'GOOD'));
    f.duplicate.name = 'other.md'; f.changes([{ id: 'NEW' }, f.duplicate]);
    const restarted = await f.restart(); f.requests.length = 0;
    await restarted.scanner.scan();
    expect(f.files.get('good/new.md')).toBe('downloaded note');
    expect(listed(f.requests).sort()).toEqual(['BAD', 'GOOD']);
  });

  it('discovers a new subtree when only its descendant change is reported', async () => {
    const f = await blockedInventory();
    f.add(item('SUB', 'sub', 'GOOD', true)); const note = item('NEW', 'new.md', 'SUB'); f.add(note);
    f.duplicate.name = 'other.md'; f.changes([note, f.duplicate]);
    const restarted = await f.restart(); f.requests.length = 0;
    await restarted.scanner.scan();
    expect(f.files.get('good/sub/new.md')).toBe('downloaded note');
    expect(listed(f.requests).sort()).toEqual(['BAD', 'GOOD', 'SUB']);
  });

  it('does not resurrect a removed file from a saved directory receipt', async () => {
    const f = await blockedInventory();
    f.metas.delete('NOTE'); f.duplicate.name = 'other.md';
    f.changes([{ id: 'NOTE', trashed: true }, f.duplicate]);
    const restarted = await f.restart(); f.requests.length = 0;
    await restarted.scanner.scan();
    expect(f.files.has('good/note.md')).toBe(false);
    expect(f.deleted.get('good/note.md')).toBe('downloaded note');
    expect(f.requests.filter(request => request.url.includes('/NOTE') && request.url.includes('alt=media'))).toHaveLength(0);
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('1');
  });

  it('cannot write an old-root receipt after the working folder changes during resume', async () => {
    const f = await blockedInventory();
    f.before(async request => { if (listed([request]).includes('BAD')) f.changeRoot(); });
    const restarted = await f.restart();
    await expect(restarted.scanner.scan()).rejects.toBeInstanceOf(CancelledError);
    const saved = await f.checkpoints.cursor.load();
    expect(saved.changesRootId).toBeUndefined();
    expect(readRecoveryCheckpoint(saved.recovery)?.root).toBe('ROOT');
    expect(f.files.get('good/note.md')).toBe('downloaded note');
  });

  it.each(['before acknowledgement', 'after acknowledgement'])('cannot lose a change when interrupted %s', async timing => {
    const f = await blockedInventory();
    const note = f.metas.get('NOTE')!; note.name = 'renamed.md'; f.changes([note]);
    const save = f.checkpoints.cursor.save;
    const writing = vi.spyOn(f.checkpoints.cursor, 'save').mockImplementation(async data => {
      const journal = readRecoveryCheckpoint(data.recovery);
      if (timing === 'before acknowledgement' && journal?.cursor === '1') throw new Error('checkpoint disk failure');
      await save(data);
    });
    f.before(async request => {
      if (timing === 'after acknowledgement' && new URL(request.url).pathname.endsWith('/NOTE')) throw new NetworkError('connection lost');
    });
    const interrupted = await f.restart();
    await expect(interrupted.scanner.scan()).rejects.toThrow(timing === 'before acknowledgement' ? 'checkpoint disk failure' : 'connection lost');
    if (timing === 'after acknowledgement') {
      expect(readRecoveryCheckpoint((await f.checkpoints.cursor.load()).recovery)).toMatchObject({ cursor: '1', queued: [{ fileId: 'NOTE' }] });
    }
    writing.mockRestore(); f.before(async () => {});
    f.duplicate.name = 'other.md'; f.changes([f.duplicate]);
    const restarted = await f.restart(); await restarted.scanner.scan();
    expect(f.files.has('good/note.md')).toBe(false);
    expect(f.files.get('good/renamed.md')).toBe('downloaded note');
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('2');
  });

  it('keeps completed receipts across a transport failure in an unfinished folder', async () => {
    const f = await discoveryFixture([item('GOOD', 'good', 'ROOT', true), item('NOTE', 'note.md', 'GOOD'), item('BAD', 'bad', 'ROOT', true)]);
    f.replayable(); f.before(async request => { if (listed([request]).includes('BAD')) throw new NetworkError('listing timeout'); });
    await expect(f.scanner.scan()).rejects.toThrow('listing timeout');
    f.before(async () => {}); f.requests.length = 0;
    const restarted = await f.restart(); await restarted.scanner.scan();
    expect(listed(f.requests)).toEqual(['BAD']);
    expect(f.files.get('good/note.md')).toBe('downloaded note');
  });

  it('rebuilds after an expired recovery position without discarding downloaded files', async () => {
    const f = await blockedInventory();
    f.duplicate.name = 'other.md'; f.changes([f.duplicate]); f.rejectToken('0');
    const restarted = await f.restart(); f.requests.length = 0;
    await restarted.scanner.scan();
    expect(listed(f.requests).sort()).toEqual(['BAD', 'GOOD', 'ROOT']);
    expect(f.files.get('good/note.md')).toBe('downloaded note');
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('1');
  });

  it('invalidates moved folder receipts and preserves existing content at the new path', async () => {
    const f = await blockedInventory();
    const moved = f.metas.get('GOOD')!; moved.name = 'renamed';
    f.duplicate.name = 'other.md'; f.changes([moved, f.duplicate]);
    const restarted = await f.restart(); f.requests.length = 0;
    await restarted.scanner.scan();
    expect(f.files.has('good/note.md')).toBe(false);
    expect(f.files.get('renamed/note.md')).toBe('downloaded note');
    expect(listed(f.requests).sort()).toEqual(['BAD', 'GOOD', 'ROOT']);
    expect(restarted.index.get('renamed/note.md')?.driveId).toBe('NOTE');
  });

  it('preserves dirty device contents while retrying a remote edit during partial recovery', async () => {
    const f = await blockedInventory();
    f.files.set('good/note.md', 'unsent device edit'); f.pendingLocal.add('good/note.md');
    const note = f.metas.get('NOTE')!; note.headRevisionId = 'new-revision'; f.setRemoteText('NOTE', 'new Drive edit');
    f.changes([note]);
    const restarted = await f.restart();
    await expect(restarted.scanner.scan()).rejects.toThrow();
    expect(f.files.get('good/note.md')).toBe('unsent device edit');
    expect((await f.checkpoints.cursor.load()).pendingChanges).toContainEqual(expect.objectContaining({ fileId: 'NOTE' }));
    expect((await f.checkpoints.cursor.load()).inventoryVerifiedAt).toBeUndefined();
  });

  it('uses saved receipts for normalized Unicode paths', async () => {
    const f = await blockedInventory('cafe\u0301');
    const restarted = await f.restart(); f.requests.length = 0;
    await expect(restarted.scanner.scan()).rejects.toThrow('Ambiguous Drive path');
    expect(listed(f.requests)).toEqual(['BAD']);
    expect(f.files.get('café/note.md')).toBe('downloaded note');
  });

  it('discards recovery state on a root change and on explicit inventory invalidation', async () => {
    const f = await blockedInventory();
    await f.remote.invalidateInventory();
    expect((await f.checkpoints.cursor.load()).recovery).toBeUndefined();
    expect(f.files.get('good/note.md')).toBe('downloaded note');
    // Match the actual root-switch drain: free verified old-root device copies
    // and clear their mappings before admitting the new working folder.
    await f.engine.unsyncAll();
    f.changeRoot(); const restarted = await f.restart(); f.requests.length = 0;
    await restarted.scanner.scan();
    expect(listed(f.requests)).toEqual(['OTHER']);
    expect((await f.checkpoints.cursor.load()).changesRootId).toBe('OTHER');
    expect(f.metas.get('NOTE')?.parents).toEqual(['GOOD']);
  });

  it('saves completed work on owner cancellation and reuses it on restart', async () => {
    const f = await discoveryFixture([item('GOOD', 'good', 'ROOT', true), item('NOTE', 'note.md', 'GOOD'), item('NEXT', 'next', 'ROOT', true)]);
    f.replayable(); const cancel = new CancelToken();
    f.before(async request => { if (listed([request]).includes('NEXT')) cancel.cancel(); });
    await expect(f.scanner.manual(cancel)).rejects.toBeInstanceOf(CancelledError);
    expect((await f.checkpoints.cursor.load()).changesToken).toBeUndefined();
    f.before(async () => {}); const restarted = await f.restart(); f.requests.length = 0;
    await restarted.scanner.scan(); expect(listed(f.requests)).toEqual(['NEXT']);
    expect(f.files.get('good/note.md')).toBe('downloaded note');
  });

  it('does not trust a partial paginated listing as a completed folder', async () => {
    const f = await discoveryFixture([item('GOOD', 'good', 'ROOT', true), item('NOTE', 'note.md', 'GOOD'),
      item('NEXT', 'next', 'ROOT', true), item('A', 'a.md', 'NEXT'), item('B', 'b.md', 'NEXT')]);
    f.replayable(); f.paginate(1);
    f.before(async request => {
      const url = new URL(request.url);
      if (listed([request]).includes('NEXT') && url.searchParams.get('pageToken') === '1') throw new NetworkError('second page timeout');
    });
    await expect(f.scanner.scan()).rejects.toThrow('second page timeout');
    const saved = readRecoveryCheckpoint((await f.checkpoints.cursor.load()).recovery)!;
    expect(saved.directories.map(directory => directory.id)).not.toContain('NEXT');
    expect(f.files.has('next/a.md')).toBe(false);
    f.before(async () => {}); const restarted = await f.restart(); f.requests.length = 0;
    await restarted.scanner.scan(); expect(listed(f.requests)).toEqual(['NEXT', 'NEXT']);
    expect(f.files.get('next/a.md')).toBe('downloaded note'); expect(f.files.get('next/b.md')).toBe('downloaded note');
  });

  it('retains all receipts when the verified cursor cannot be saved', async () => {
    const f = await blockedInventory();
    f.duplicate.name = 'other.md'; f.changes([f.duplicate]);
    const save = f.checkpoints.cursor.save;
    const writing = vi.spyOn(f.checkpoints.cursor, 'save').mockImplementation(async data => {
      if (data.changesToken !== undefined) throw new Error('cannot commit cursor');
      await save(data);
    });
    const interrupted = await f.restart(); await expect(interrupted.scanner.scan()).rejects.toThrow('cannot commit cursor');
    const saved = await f.checkpoints.cursor.load();
    expect(saved.changesToken).toBeUndefined(); expect(saved.inventoryVerifiedAt).toBeUndefined();
    expect(readRecoveryCheckpoint(saved.recovery)?.directories.map(d => d.id).sort()).toEqual(['BAD', 'GOOD', 'ROOT']);
    writing.mockRestore(); const restarted = await f.restart(); f.requests.length = 0;
    await restarted.scanner.scan(); expect(listed(f.requests)).toEqual([]);
    expect((await f.checkpoints.cursor.load()).recovery).toBeUndefined();
  });

  it.each(['schema', 'root', 'applied IDs'])('refuses an incompatible saved %s without using its receipts', async corruption => {
    const f = await blockedInventory();
    const saved = await f.checkpoints.cursor.load();
    const recovery = readRecoveryCheckpoint(saved.recovery)!;
    if (corruption === 'schema') recovery.version = 2 as 1;
    else if (corruption === 'root') recovery.root = 'ANOTHER_ROOT';
    else recovery.applied = ['UNREAD_ID'];
    await f.checkpoints.cursor.save({ ...saved, recovery });
    const restarted = await f.restart(); f.requests.length = 0;
    await expect(restarted.scanner.scan()).rejects.toThrow('Ambiguous Drive path');
    expect(listed(f.requests).sort()).toEqual(['BAD', 'GOOD', 'ROOT']);
    expect((await f.checkpoints.cursor.load()).inventoryVerifiedAt).toBeUndefined();
  });
});
