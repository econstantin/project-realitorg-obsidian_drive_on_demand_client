import { describe, it, expect, vi } from 'vitest';
import { RemoteChangeSync, type RemoteChangeSyncOptions } from './remote-change-sync';
import { MirrorIndex, type MirrorEntry } from '../mirror/mirror-index';
import { SelectiveSyncState } from './selective-sync-state';
import type { PersistAdapter } from '../auth/token-store';
import { hashContent } from '../util/content-hash';
import { md5 } from '../util/md5';
import { PathLocks } from '../util/path-locks';
import { LocalSyncError } from '../util/local-sync-error';
import { IncrementalRootScan } from './incremental-root-scan';
import { NetworkError } from '../util/network-error';

function ad() {
  const raw: Record<string, unknown> = {};
  const a: PersistAdapter = { async load() { return raw; }, async save(d) { Object.keys(raw).forEach((k) => delete raw[k]); Object.assign(raw, d); } };
  return { a, raw };
}
const fileEntry = (driveId: string): MirrorEntry => ({ driveId, mimeType: 'text/markdown', isFolder: false, hydrated: true, pinned: true, syncedHash: hashContent(''), md5Checksum: md5(new ArrayBuffer(0)) });
const folderEntry = (driveId: string): MirrorEntry => ({ driveId, mimeType: 'application/vnd.google-apps.folder', isFolder: true, hydrated: true, pinned: true });

type Change = { fileId: string; removed: boolean; name?: string; parents?: string[]; mimeType?: string };
function makeDrive(changes: Change[], rootId = 'REALROOT') {
  return {
    getStartPageToken: vi.fn(async () => 'START'),
    getRootFolderId: vi.fn(async () => rootId),
    listChanges: vi.fn(async () => ({ changes, newStartPageToken: 'NEXT' })),
    fileStatus: vi.fn(async (id: string): Promise<{ gone: true } | { gone: false; parents: string[] }> =>
      id.startsWith('GONE') ? { gone: true } : { gone: false, parents: [id.startsWith('MOVED') ? 'AILLEURS' : 'DIR'] }),
  };
}

async function setup(
  changes: Change[],
  seed: (i: MirrorIndex, s: SelectiveSyncState) => Promise<void>,
  token = 'CUR',
  extra: Partial<RemoteChangeSyncOptions> = {},
) {
  const index = new MirrorIndex(ad().a); await index.load();
  const state = new SelectiveSyncState(ad().a); await state.load();
  await seed(index, state);
  const vault = { rename: vi.fn(async () => {}), trashToVault: vi.fn(async (_path: string) => {}),
    readText: async (_path: string) => '', readBinary: async (_path: string) => new ArrayBuffer(0) };
  const pull = { refreshFile: vi.fn(async () => 'pulled') };
  const resyncFullFolder = vi.fn(async () => {});
  const onRemoteChanges = vi.fn();
  const { a, raw } = ad();
  raw.changesToken = token;
  const drive = makeDrive(changes);
  const opts: RemoteChangeSyncOptions = {
    drive, index, state, vault, pull, rootId: () => 'root', adapter: a, resyncFullFolder, onRemoteChanges, ...extra,
  };
  const rcs = new RemoteChangeSync(opts);
  await rcs.load();
  return { rcs, index, state, vault, pull, drive, raw, opts, resyncFullFolder, onRemoteChanges };
}

describe('RemoteChangeSync local failure isolation', () => {
  it('does not let one failed local removal block unrelated removals or retry successes', async () => {
    const { rcs, vault, index, raw, drive } = await setup([
      { fileId: 'A', removed: true }, { fileId: 'B', removed: true },
    ], async (i, s) => {
      await i.set('a.md', fileEntry('A')); await i.set('b.md', fileEntry('B'));
      await s.setFileSynced('a.md', true); await s.setFileSynced('b.md', true);
    });
    vault.trashToVault.mockImplementation(async (path) => {
      if (path === 'a.md') throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    await expect(rcs.scan()).rejects.toThrow('permission denied');
    expect(vault.trashToVault.mock.calls.map(([p]) => p)).toEqual(['a.md', 'b.md']);
    expect(index.has('a.md')).toBe(true); expect(index.has('b.md')).toBe(false);
    expect(raw.pendingChanges).toEqual([{ fileId: 'A', reason: 'permission denied' }]);
    expect(raw.changesToken).toBe('NEXT');
    drive.fileStatus.mockResolvedValue({ gone: true });
    drive.listChanges.mockResolvedValue({ changes: [], newStartPageToken: 'AFTER' });
    await expect(rcs.scan()).rejects.toThrow('permission denied');
    expect(vault.trashToVault.mock.calls.map(([p]) => p)).toEqual(['a.md', 'b.md', 'a.md']);
  });

  it('persists a failed new-file folder resync until a later retry succeeds', async () => {
    const { rcs, drive, raw, resyncFullFolder } = await setup([
      { fileId: 'NEW', removed: false, name: 'new.md', parents: ['DIR'] },
    ], async (i, s) => {
      await i.set('dir', folderEntry('DIR'));
      await s.setFolderFull('dir', [], [], true);
    });
    resyncFullFolder.mockRejectedValueOnce(new LocalSyncError('download blocked by local content'));
    await expect(rcs.scan()).rejects.toThrow('download blocked');
    expect(raw.changesToken).toBe('NEXT');
    expect(raw.pendingChanges).toEqual([{ fileId: 'NEW', reason: 'download blocked by local content' }]);
    drive.fileStatus.mockResolvedValue({ gone: false, name: 'new.md', parents: ['DIR'] } as never);
    drive.listChanges.mockResolvedValue({ changes: [], newStartPageToken: 'AFTER' });
    await rcs.scan();
    expect(resyncFullFolder).toHaveBeenCalledTimes(2);
    expect(raw.pendingChanges).toEqual([]);
  });

  it('advances unrelated changes, persists a collision, and retries fresh metadata after restart', async () => {
    const { rcs, index, state, vault, pull, drive, raw, opts } = await setup([
      { fileId: 'A', removed: false, name: 'b.md', parents: ['REALROOT'] },
      { fileId: 'C', removed: false, name: 'c.md', parents: ['REALROOT'] },
    ], async (i, s) => {
      for (const [path, id] of [['a.md', 'A'], ['b.md', 'B'], ['c.md', 'C']]) {
        await i.set(path, fileEntry(id)); await s.setFileSynced(path, true);
      }
    });
    await expect(rcs.scan()).rejects.toThrow(/destination/i);
    expect(pull.refreshFile).toHaveBeenCalledWith('c.md');
    expect(index.get('a.md')?.driveId).toBe('A');
    expect(index.get('b.md')?.driveId).toBe('B');
    expect(state.allSynced()).toEqual(['a.md', 'b.md', 'c.md']);
    expect(raw.changesToken).toBe('NEXT');
    const deferred = raw.pendingChanges as { fileId: string; reason: string }[];
    expect(deferred).toHaveLength(1);
    expect(deferred[0].fileId).toBe('A');
    expect(deferred[0].reason).toMatch(/destination/i);

    // Another device changed the target again: do not replay the obsolete b.md rename.
    drive.fileStatus.mockResolvedValue({ gone: false, name: 'renamed.md', parents: ['REALROOT'] } as never);
    drive.listChanges.mockResolvedValue({ changes: [], newStartPageToken: 'AFTER' });
    const resumed = new RemoteChangeSync(opts); await resumed.load();
    await resumed.scan();
    expect(vault.rename).toHaveBeenCalledWith('a.md', 'renamed.md');
    expect(index.get('renamed.md')?.driveId).toBe('A');
    expect(index.get('b.md')?.driveId).toBe('B');
    expect(raw.pendingChanges).toEqual([]);
    expect(resumed.pendingIssue()).toBeUndefined();
    expect(raw.changesToken).toBe('AFTER');
  });

  it('isolates a deterministic vault failure without treating it as a network outage', async () => {
    const { rcs, vault, pull, raw, index } = await setup([
      { fileId: 'A', removed: false, name: 'renamed.md', parents: ['REALROOT'] },
      { fileId: 'B', removed: false, name: 'b.md', parents: ['REALROOT'] },
    ], async (i, s) => {
      await i.set('a.md', fileEntry('A')); await i.set('b.md', fileEntry('B'));
      await s.setFileSynced('a.md', true); await s.setFileSynced('b.md', true);
    });
    vault.rename.mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    await expect(rcs.scan()).rejects.toThrow(/disk full/);
    expect(pull.refreshFile).toHaveBeenCalledWith('b.md');
    expect(index.get('a.md')?.driveId).toBe('A');
    expect(raw.changesToken).toBe('NEXT');
    const deferred = raw.pendingChanges as { fileId: string; reason: string }[];
    expect(deferred).toHaveLength(1);
    expect(deferred[0].fileId).toBe('A');
    expect(deferred[0].reason).toContain('disk full');
  });
});

describe('RemoteChangeSync rename collisions', () => {
  it('rejects an untracked local destination before reindexing or renaming', async () => {
    const vault = {
      exists: vi.fn(async () => true),
      rename: vi.fn(async () => {}),
      trashToVault: vi.fn(async () => {}),
    };
    const { rcs, index, state } = await setup(
      [{ fileId: 'A', removed: false, name: 'personal.md', parents: ['REALROOT'] }],
      async (i, s) => { await i.set('a.md', fileEntry('A')); await s.setFileSynced('a.md', true); },
      'CUR', { vault },
    );
    await expect(rcs.scan()).rejects.toThrow(/destination/i);
    expect(index.get('a.md')?.driveId).toBe('A');
    expect(index.has('personal.md')).toBe(false);
    expect(state.allSynced()).toEqual(['a.md']);
    expect(vault.rename).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps both items tracked when a remote rename collides (folder=%s)', async (folder) => {
    const from = folder ? 'source' : 'a.md';
    const to = folder ? 'destination' : 'b.md';
    const { rcs, index, state, vault } = await setup(
      [{ fileId: 'A', removed: false, name: to, parents: ['REALROOT'] }],
      async (i, s) => {
        await i.set(from, folder ? folderEntry('A') : fileEntry('A'));
        await i.set(to, folder ? folderEntry('B') : fileEntry('B'));
        if (folder) {
          await i.set(`${from}/a.md`, fileEntry('CHILD_A'));
          await i.set(`${to}/b.md`, fileEntry('CHILD_B'));
          await s.setFolderFull(from, [`${from}/a.md`], [], true);
          await s.setFolderFull(to, [`${to}/b.md`], [], true);
        } else {
          await s.setFileSynced(from, true); await s.setFileSynced(to, true);
        }
      },
    );
    const entries = index.paths().map((p) => [p, index.get(p)]);
    const synced = state.allSynced();
    const full = state.allFullFolders();
    vault.rename.mockRejectedValue(new Error('destination already exists'));
    await expect(rcs.scan()).rejects.toThrow(/destination/i);
    expect(index.paths().map((p) => [p, index.get(p)])).toEqual(entries);
    expect(state.allSynced()).toEqual(synced);
    expect(state.allFullFolders()).toEqual(full);
    expect(vault.rename).not.toHaveBeenCalled();
  });
});

describe('RemoteChangeSync', () => {
  it.each([
    ['root', 'WORK'],
    ['WORK', 'OTHER'],
    ['WORK', 'root'],
  ])('repair uses the current working root after switching from %s to %s', async (first, second) => {
    let root = first;
    const { rcs, drive, index, state, vault } = await setup([], async () => {}, 'CUR', { rootId: () => root });
    await rcs.repair(); // Populate the mapping for the original root.
    root = second;
    await index.set('note.md', fileEntry('FILE'));
    await state.setFileSynced('note.md', true);
    drive.fileStatus.mockResolvedValue({ gone: false, parents: [second === 'root' ? 'REALROOT' : second] });
    await rcs.repair();
    expect(vault.trashToVault).not.toHaveBeenCalled();
    expect(vault.rename).not.toHaveBeenCalled();
    expect(index.get('note.md')?.driveId).toBe('FILE');
    expect(state.isSynced('note.md')).toBe(true);
  });

  it('reconcileOrphans: gone → .trash; moved into an unsynced folder → moved locally; out of the root → .trash; still there → intact', async () => {
    const { rcs, vault, index, state, drive, onRemoteChanges } = await setup([], async (i, s) => {
      await i.set('dir', folderEntry('DIR'));
      for (const [p, id] of [['dir/gone.md', 'GONE1'], ['dir/moved.md', 'M'], ['dir/out.md', 'O'], ['dir/here.md', 'HERE1']]) {
        await i.set(p, fileEntry(id)); await s.setFileSynced(p, true);
      }
    });
    drive.fileStatus.mockImplementation(async (id: string) => {
      if (id === 'GONE1') return { gone: true };
      if (id === 'M') return { gone: false, parents: ['SORTED'], name: 'moved.md' } as never;
      if (id === 'SORTED') return { gone: false, parents: ['ARCHIVE'], name: 'Sorted' } as never;
      if (id === 'ARCHIVE') return { gone: false, parents: ['REALROOT'], name: 'Archive' } as never;
      if (id === 'O') return { gone: false, parents: ['SHARED'], name: 'out.md' } as never;
      if (id === 'SHARED') return { gone: false, parents: [], name: 'Shared' } as never;
      return { gone: false, parents: ['DIR'], name: 'here.md' } as never;
    });
    await rcs.reconcileOrphans(['dir/gone.md', 'dir/moved.md', 'dir/out.md', 'dir/here.md']);
    expect(vault.rename).toHaveBeenCalledWith('dir/moved.md', 'Archive/Sorted/moved.md');
    expect(index.get('Archive/Sorted/moved.md')?.driveId).toBe('M');
    expect(state.isSynced('Archive/Sorted/moved.md')).toBe(true);
    expect(vault.trashToVault).toHaveBeenCalledTimes(2);
    expect(vault.trashToVault).toHaveBeenCalledWith('dir/gone.md', expect.any(Function));
    expect(vault.trashToVault).toHaveBeenCalledWith('dir/out.md', expect.any(Function));
    expect(index.has('dir/out.md')).toBe(false);
    expect(index.has('dir/here.md')).toBe(true);
    expect(onRemoteChanges).toHaveBeenCalled();
  });

  it('scan: file sorted on the drive into folders not synced here → moved locally, tracked BEFORE the rename', async () => {
    const { rcs, vault, index, drive } = await setup(
      [{ fileId: 'FILE', removed: false, name: 'note.md', parents: ['SORTED'] }],
      async (i, s) => { await i.set('inbox/note.md', fileEntry('FILE')); await s.setFileSynced('inbox/note.md', true); },
    );
    drive.fileStatus.mockImplementation(async (id: string) =>
      (id === 'SORTED' ? { gone: false, parents: ['REALROOT'], name: 'Sorted' } : { gone: true }) as never);
    let trackedAtRename = false;
    vault.rename.mockImplementation(async () => { trackedAtRename = index.has('Sorted/note.md'); });
    await rcs.scan();
    expect(vault.rename).toHaveBeenCalledWith('inbox/note.md', 'Sorted/note.md');
    expect(trackedAtRename).toBe(true);
    expect(index.has('inbox/note.md')).toBe(false);
  });

  it('reconcileOrphans: unpushed local changes → kept as a visible conflict', async () => {
    const { rcs, vault, index } = await setup([], async (i, s) => {
      await i.set('dir', folderEntry('DIR')); await i.set('dir/gone.md', fileEntry('GONE1')); await s.setFileSynced('dir/gone.md', true);
    }, 'CUR', { hasPendingPush: () => true });
    await expect(rcs.reconcileOrphans(['dir/gone.md'])).rejects.toThrow('Deletion conflict');
    expect(vault.trashToVault).not.toHaveBeenCalled();
    expect(index.has('dir/gone.md')).toBe(true);
  });

  it('an untracked change within the selected root requests discovery; no change does not', async () => {
    const withChanges = await setup([{ fileId: 'INCONNU', removed: false, name: 'x.md', parents: ['REALROOT'] }], async () => {});
    expect(await withChanges.rcs.scan()).toBe(true);
    expect(withChanges.onRemoteChanges).toHaveBeenCalledTimes(1);
    const without = await setup([], async () => {});
    expect(await without.rcs.scan()).toBe(false);
    expect(without.onRemoteChanges).not.toHaveBeenCalled();
  });

  it('does not request root discovery for unrelated account changes, but follows new nested folders', async () => {
    const outside = await setup([{ fileId: 'OTHERFILE', removed: false, name: 'other.md', parents: ['OTHERDIR'] }], async () => {});
    outside.drive.fileStatus.mockImplementation(async id => ({ gone: false, name: id, parents: id === 'OTHERDIR' ? ['OUTSIDEROOT'] : [] }));
    expect(await outside.rcs.scan()).toBe(false);
    expect(outside.raw.changesToken).toBe('NEXT');
    expect(outside.onRemoteChanges).not.toHaveBeenCalled();

    const nested = await setup([{ fileId: 'NEWNOTE', removed: false, name: 'new.md', parents: ['NEWFOLDER'] }], async () => {});
    nested.drive.fileStatus.mockResolvedValue({ gone: false, name: 'new', parents: ['REALROOT'] } as never);
    expect(await nested.rcs.scan()).toBe(true);
    expect(nested.onRemoteChanges).toHaveBeenCalledTimes(1);
  });

  it('keeps the verified inventory on an unrelated Drive change while advancing its cursor', async () => {
    const changes: Change[] = [];
    const f = await setup(changes, async () => {});
    f.drive.fileStatus.mockResolvedValue({ gone: false, parents: ['OUTSIDEROOT'] });
    const root = { id: 'REALROOT' };
    const discover = vi.fn(async () => {}); const sweepLocal = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes: () => f.rcs.scan(), discover, sweepLocal });
    await scan.scan();
    changes.push({ fileId: 'OUTSIDEFILE', removed: false, name: 'note.md', parents: ['OUTSIDEDIR'] });
    await scan.scan();
    expect(discover).toHaveBeenCalledTimes(1);
    expect(sweepLocal).toHaveBeenCalledTimes(1);
    expect(f.raw.changesToken).toBe('NEXT');
  });

  it('refreshes a tracked content edit without restarting discovery', async () => {
    const f = await setup([], async (index, state) => {
      await index.set('note.md', fileEntry('NOTE'));
      await state.setFileSynced('note.md', true);
    });
    const root = { id: 'REALROOT' };
    const discover = vi.fn(async () => {}); const sweepLocal = vi.fn(async () => {});
    const scan = new IncrementalRootScan({ root: () => root, changes: () => f.rcs.scan(), discover, sweepLocal });
    await scan.scan();
    f.drive.listChanges.mockResolvedValueOnce({ changes: [
      { fileId: 'NOTE', removed: false, name: 'note.md', parents: ['REALROOT'], mimeType: 'text/markdown' },
    ], newStartPageToken: 'AFTER' });
    await scan.scan();
    expect(f.pull.refreshFile).toHaveBeenCalledWith('note.md');
    expect(f.onRemoteChanges).toHaveBeenCalledTimes(1);
    expect(discover).toHaveBeenCalledTimes(1);
    expect(sweepLocal).toHaveBeenCalledTimes(1);
    expect(f.raw.changesToken).toBe('AFTER');
  });

  it.each([
    { path: 'dir/note.md', name: 'note.md', mimeType: 'text/markdown' },
    { path: 'dir/Budget.md', name: 'Budget', mimeType: 'application/vnd.google-apps.document' },
  ])('handles a nested tracked $mimeType without rediscovering the tree', async ({ path, name, mimeType }) => {
    const f = await setup([{ fileId: 'NOTE', removed: false, name, parents: ['DIR'], mimeType }], async (index, state) => {
      await index.set('dir', folderEntry('DIR'));
      await index.set(path, { ...fileEntry('NOTE'), mimeType });
      await state.setFileSynced(path, true);
    });
    expect(await f.rcs.scan()).toBe(false);
    expect(f.pull.refreshFile).toHaveBeenCalledWith(path);
    expect(f.onRemoteChanges).toHaveBeenCalledTimes(1);
  });

  it('still requests discovery for tracked structural or incomplete changes', async () => {
    const seed = async (index: MirrorIndex, state: SelectiveSyncState) => {
      await index.set('note.md', fileEntry('NOTE'));
      await state.setFileSynced('note.md', true);
    };
    const rename = await setup([{ fileId: 'NOTE', removed: false, name: 'renamed.md', parents: ['REALROOT'], mimeType: 'text/markdown' }], seed);
    expect(await rename.rcs.scan()).toBe(true);
    expect(rename.vault.rename).toHaveBeenCalledWith('note.md', 'renamed.md');

    const moved = await setup([{ fileId: 'NOTE', removed: false, name: 'note.md', parents: ['DIR'], mimeType: 'text/markdown' }],
      async (index, state) => { await seed(index, state); await index.set('dir', folderEntry('DIR')); });
    expect(await moved.rcs.scan()).toBe(true);
    expect(moved.vault.rename).toHaveBeenCalledWith('note.md', 'dir/note.md');

    const unknown = await setup([{ fileId: 'NOTE', removed: false, name: 'note.md', parents: ['REALROOT'] }], seed);
    expect(await unknown.rcs.scan()).toBe(true); // missing type cannot prove a content-only edit

    const partial = await setup([{ fileId: 'NOTE', removed: false, name: 'note.md', parents: ['REALROOT'], mimeType: 'text/markdown' }],
      async (index, _state) => { await index.set('note.md', { ...fileEntry('NOTE'), hydrated: false }); });
    expect(await partial.rcs.scan()).toBe(true); // incomplete download still needs discovery

    const folder = await setup([{ fileId: 'DIR', removed: false, name: 'dir', parents: ['REALROOT'], mimeType: 'application/vnd.google-apps.folder' }],
      async (index, _state) => { await index.set('dir', folderEntry('DIR')); });
    expect(await folder.rcs.scan()).toBe(true);
  });

  it('requests discovery when an untracked change has unknown ancestry', async () => {
    const f = await setup([{ fileId: 'UNKNOWN', removed: false, name: 'note.md' }], async () => {});
    expect(await f.rcs.scan()).toBe(true);
    expect(f.onRemoteChanges).toHaveBeenCalledTimes(1);
    const removed = await setup([{ fileId: 'UNKNOWN', removed: true }], async () => {});
    expect(await removed.rcs.scan()).toBe(true);
  });

  it('filters an unrelated removal when its reported parent remains outside the root', async () => {
    const f = await setup([{ fileId: 'REMOVED', removed: true, parents: ['OTHERDIR'] }], async () => {});
    f.drive.fileStatus.mockResolvedValue({ gone: false, parents: ['OUTSIDEROOT'] });
    expect(await f.rcs.scan()).toBe(false);
  });

  it('does not advance the change cursor when ancestry cannot be checked offline', async () => {
    const f = await setup([{ fileId: 'NEW', removed: false, name: 'new.md', parents: ['UNKNOWNPARENT'] }], async () => {});
    f.drive.fileStatus.mockRejectedValueOnce(new NetworkError('offline'));
    await expect(f.rcs.scan()).rejects.toThrow('offline');
    expect(f.raw.changesToken).toBe('CUR');
  });

  it('rejects an incomplete or cyclic changes cursor rather than reporting a clean poll', async () => {
    const missing = await setup([], async () => {});
    missing.drive.listChanges.mockResolvedValueOnce({ changes: [] } as never);
    await expect(missing.rcs.scan()).rejects.toThrow('omitted its next token');
    const cycle = await setup([], async () => {});
    cycle.drive.listChanges.mockResolvedValueOnce({ changes: [], nextPageToken: 'CUR' } as never);
    await expect(cycle.rcs.scan()).rejects.toThrow('repeated a token');
  });

  it('first pass (no token): establishes the reference point, touches nothing', async () => {
    const index = new MirrorIndex(ad().a); await index.load();
    const state = new SelectiveSyncState(ad().a); await state.load();
    const vault = { rename: vi.fn(async () => {}), trashToVault: vi.fn(async () => {}) };
    const pull = { refreshFile: vi.fn(async () => 'x') };
    const { a, raw } = ad();
    const drive = makeDrive([]);
    const rcs = new RemoteChangeSync({ drive, index, state, vault, pull, rootId: () => 'root', adapter: a });
    await rcs.load();
    expect(await rcs.scan()).toBe(true);
    expect(drive.getStartPageToken).toHaveBeenCalledTimes(1);
    expect(drive.listChanges).not.toHaveBeenCalled();
    expect(raw.changesToken).toBe('START');
  });

  it('rename on Drive (same tracked folder) → renames locally + reindexes + pulls the content', async () => {
    const { rcs, index, state, vault, pull, raw } = await setup(
      [{ fileId: 'FILE', removed: false, name: 'nouveau.md', parents: ['DIR'] }],
      async (i, s) => { await i.set('dir', folderEntry('DIR')); await i.set('dir/ancien.md', fileEntry('FILE')); await s.setFileSynced('dir/ancien.md', true); },
    );
    await rcs.scan();
    expect(vault.rename).toHaveBeenCalledWith('dir/ancien.md', 'dir/nouveau.md');
    expect(index.get('dir/ancien.md')).toBeUndefined();
    expect(index.get('dir/nouveau.md')?.driveId).toBe('FILE');
    expect(state.isSynced('dir/nouveau.md')).toBe(true);
    expect(pull.refreshFile).toHaveBeenCalledWith('dir/nouveau.md');
    expect(raw.changesToken).toBe('NEXT');
  });

  it('rename at the ROOT (parent = real root id) → uses getRootFolderId', async () => {
    const { rcs, vault, index } = await setup(
      [{ fileId: 'FILE', removed: false, name: 'renommee.md', parents: ['REALROOT'] }],
      async (i, s) => { await i.set('note.md', fileEntry('FILE')); await s.setFileSynced('note.md', true); },
    );
    await rcs.scan();
    expect(vault.rename).toHaveBeenCalledWith('note.md', 'renommee.md');
    expect(index.get('renommee.md')?.driveId).toBe('FILE');
  });

  it('content modified (same name/folder) → no rename, pulls the content', async () => {
    const { rcs, vault, pull } = await setup(
      [{ fileId: 'FILE', removed: false, name: 'note.md', parents: ['DIR'] }],
      async (i, s) => { await i.set('dir', folderEntry('DIR')); await i.set('dir/note.md', fileEntry('FILE')); await s.setFileSynced('dir/note.md', true); },
    );
    await rcs.scan();
    expect(vault.rename).not.toHaveBeenCalled();
    expect(pull.refreshFile).toHaveBeenCalledWith('dir/note.md');
  });

  it('remote deletion → vault .trash, no longer tracked, no rename nor pull', async () => {
    const { rcs, vault, pull, index, state } = await setup(
      [{ fileId: 'FILE', removed: true }],
      async (i, s) => { await i.set('dir/note.md', fileEntry('FILE')); await s.setFileSynced('dir/note.md', true); },
    );
    await rcs.scan();
    expect(vault.trashToVault).toHaveBeenCalledWith('dir/note.md', expect.any(Function));
    expect(vault.rename).not.toHaveBeenCalled();
    expect(pull.refreshFile).not.toHaveBeenCalled();
    expect(index.get('dir/note.md')).toBeUndefined();
    expect(state.isSynced('dir/note.md')).toBe(false);
  });

  it('remote deletion of a file with unpushed local changes → kept locally as a visible conflict', async () => {
    const { rcs, vault, index } = await setup(
      [{ fileId: 'FILE', removed: true }],
      async (i, s) => { await i.set('dir/note.md', fileEntry('FILE')); await s.setFileSynced('dir/note.md', true); },
      'CUR',
      { hasPendingPush: (p) => p === 'dir/note.md' },
    );
    await expect(rcs.scan()).rejects.toThrow('Deletion conflict');
    expect(vault.trashToVault).not.toHaveBeenCalled();
    expect(index.get('dir/note.md')?.driveId).toBe('FILE');
  });

  it('folder deleted on Drive with its content → a single send to .trash (the folder)', async () => {
    const { rcs, vault, index, state } = await setup(
      [{ fileId: 'DIR', removed: true }, { fileId: 'FILE', removed: true }],
      async (i, s) => {
        await i.set('dir', folderEntry('DIR')); await i.set('dir/note.md', fileEntry('FILE'));
        await s.setFolderFull('dir', ['dir/note.md'], [], true);
      },
    );
    await rcs.scan();
    expect(vault.trashToVault).toHaveBeenCalledTimes(1);
    expect(vault.trashToVault).toHaveBeenCalledWith('dir', expect.any(Function));
    expect(index.paths()).toEqual([]);
    expect(state.folderState('dir')).toBe('unchecked');
  });

  it('more than 10 remote deletions → nothing locally without confirmation', async () => {
    const ids = Array.from({ length: 11 }, (_, k) => `F${k}`);
    const seed = async (i: MirrorIndex, s: SelectiveSyncState) => {
      for (const id of ids) { await i.set(`n${id}.md`, fileEntry(id)); await s.setFileSynced(`n${id}.md`, true); }
    };
    const changes = ids.map((id) => ({ fileId: id, removed: true }));
    const refused = await setup(changes, seed, 'CUR', { confirmMassDelete: async () => false });
    await refused.rcs.scan();
    expect(refused.vault.trashToVault).not.toHaveBeenCalled();
    expect(refused.index.paths()).toEqual([]); // no longer tracked: local files kept, greyed out
    const noPrompt = await setup(changes, seed);
    await noPrompt.rcs.scan();
    expect(noPrompt.vault.trashToVault).not.toHaveBeenCalled();
    const accepted = await setup(changes, seed, 'CUR', { confirmMassDelete: async (n) => n === 11 });
    await accepted.rcs.scan();
    expect(accepted.vault.trashToVault).toHaveBeenCalledTimes(11);
  });

  it('change of an UNTRACKED file whose parent is NOT full-sync → ignored (no auto download)', async () => {
    const { rcs, vault, pull, resyncFullFolder } = await setup(
      [{ fileId: 'INCONNU', removed: false, name: 'x.md', parents: ['DIR'] }],
      async (i) => { await i.set('dir', folderEntry('DIR')); }, // folder indexed but NOT marked full
    );
    await rcs.scan();
    expect(vault.rename).not.toHaveBeenCalled();
    expect(pull.refreshFile).not.toHaveBeenCalled();
    expect(resyncFullFolder).not.toHaveBeenCalled();
  });

  it('NEW file whose parent IS a full-sync folder → re-sync of the parent folder', async () => {
    const { rcs, resyncFullFolder } = await setup(
      [{ fileId: 'NEW', removed: false, name: 'nouvelle.md', parents: ['DIR'] }],
      async (i, s) => {
        await i.set('dir', folderEntry('DIR'));
        await s.setFolderFull('dir', [], [], true); // folder synced IN FULL
      },
    );
    await rcs.scan();
    expect(resyncFullFolder).toHaveBeenCalledWith('dir');
    expect(resyncFullFolder).toHaveBeenCalledTimes(1);
  });

  it('several new files in the SAME full folder → a single re-sync (dedup)', async () => {
    const { rcs, resyncFullFolder } = await setup(
      [
        { fileId: 'N1', removed: false, name: 'a.md', parents: ['DIR'] },
        { fileId: 'N2', removed: false, name: 'b.md', parents: ['DIR'] },
      ],
      async (i, s) => { await i.set('dir', folderEntry('DIR')); await s.setFolderFull('dir', [], [], true); },
    );
    await rcs.scan();
    expect(resyncFullFolder).toHaveBeenCalledTimes(1);
    expect(resyncFullFolder).toHaveBeenCalledWith('dir');
  });

  it('new file at the full ROOT → root re-sync (parent = real root id)', async () => {
    const { rcs, resyncFullFolder } = await setup(
      [{ fileId: 'NEW', removed: false, name: 'note.md', parents: ['REALROOT'] }],
      async (i, s) => { await s.setFolderFull('', [], [], true); },
    );
    await rcs.scan();
    expect(resyncFullFolder).toHaveBeenCalledWith('');
  });

  it('a failing change is deferred: following ones go through, token advances, and the issue stays visible', async () => {
    const { rcs, pull, raw } = await setup(
      [{ fileId: 'A', removed: false, name: 'a.md', parents: ['REALROOT'] }, { fileId: 'B', removed: false, name: 'b.md', parents: ['REALROOT'] }],
      async (i, s) => {
        await i.set('a.md', fileEntry('A')); await s.setFileSynced('a.md', true);
        await i.set('b.md', fileEntry('B')); await s.setFileSynced('b.md', true);
      },
    );
    pull.refreshFile.mockImplementationOnce(async () => { throw new Error('Drive readText 500'); });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(rcs.scan()).rejects.toThrow('Drive readText 500');
    spy.mockRestore();
    expect(pull.refreshFile).toHaveBeenCalledWith('b.md');
    expect(raw.changesToken).toBe('NEXT');
    expect(raw.pendingChanges).toEqual([{ fileId: 'A', reason: 'Drive readText 500' }]);
    expect(rcs.pendingIssue()).toContain('Drive readText 500');
  });

  it('several pages: token saved after each page, a failing page does not lose the previous ones', async () => {
    const { rcs, pull, raw, drive } = await setup([], async (i, s) => {
      await i.set('a.md', fileEntry('A')); await s.setFileSynced('a.md', true);
    });
    drive.listChanges
      .mockImplementationOnce(async () => ({ changes: [{ fileId: 'A', removed: false, name: 'a.md', parents: ['REALROOT'] }], nextPageToken: 'P2' }) as never)
      .mockImplementationOnce(async () => { throw new Error('Drive changes 503'); });
    await expect(rcs.scan()).rejects.toThrow('503');
    expect(pull.refreshFile).toHaveBeenCalledWith('a.md');
    expect(raw.changesToken).toBe('P2');
  });

  it('connection lost mid-page: sweep interrupted, token not advanced (page redone)', async () => {
    const { rcs, pull, raw } = await setup(
      [{ fileId: 'A', removed: false, name: 'a.md', parents: ['REALROOT'] }],
      async (i, s) => { await i.set('a.md', fileEntry('A')); await s.setFileSynced('a.md', true); },
    );
    pull.refreshFile.mockImplementationOnce(async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); });
    await expect(rcs.scan()).rejects.toThrow('DISCONNECTED');
    expect(raw.changesToken).toBe('CUR');
  });

  it('repair: deleted → .trash, renamed → put back in place, moved out of the root → .trash, failure → counted', async () => {
    const { rcs, vault, index, drive } = await setup([], async (i, s) => {
      await i.set('dir', folderEntry('DIR'));
      for (const [p, id] of [['dir/gone.md', 'G'], ['dir/old.md', 'R'], ['dir/out.md', 'O'], ['dir/ok.md', 'K'], ['dir/err.md', 'E']]) {
        await i.set(p, fileEntry(id)); await s.setFileSynced(p, true);
      }
    });
    drive.fileStatus.mockImplementation(async (id: string) => {
      if (id === 'G') return { gone: true };
      if (id === 'E') throw new Error('Drive fileStatus 500: x');
      if (id === 'DIR') return { gone: false, parents: ['REALROOT'], name: 'dir' } as never;
      if (id === 'R') return { gone: false, parents: ['DIR'], name: 'new.md' } as never;
      if (id === 'O') return { gone: false, parents: ['AILLEURS'], name: 'out.md' } as never;
      if (id === 'AILLEURS') return { gone: false, parents: [], name: 'Shared' } as never;
      return { gone: false, parents: ['DIR'], name: 'ok.md' } as never;
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await rcs.repair();
    spy.mockRestore();
    expect(r).toEqual({ renamed: 1, removed: 2, relinked: 0, relinkPending: 0, removalPending: 0, failed: 1 });
    expect(vault.rename).toHaveBeenCalledWith('dir/old.md', 'dir/new.md');
    expect(vault.trashToVault).toHaveBeenCalledWith('dir/gone.md', expect.any(Function));
    expect(vault.trashToVault).toHaveBeenCalledWith('dir/out.md', expect.any(Function));
    expect(index.has('dir/new.md')).toBe(true);
    expect(index.has('dir/out.md')).toBe(false);
    expect(index.has('dir/ok.md')).toBe(true);
  });

  it('repair: folder renamed on the drive → its content follows, without a duplicate rename', async () => {
    const { rcs, vault, index, drive } = await setup([], async (i, s) => {
      await i.set('dir', folderEntry('DIR'));
      await i.set('dir/a.md', fileEntry('A')); await s.setFileSynced('dir/a.md', true);
    });
    drive.fileStatus.mockImplementation(async (id: string) =>
      (id === 'DIR' ? { gone: false, parents: ['REALROOT'], name: 'dossier' } : { gone: false, parents: ['DIR'], name: 'a.md' }) as never);
    const r = await rcs.repair();
    expect(r.renamed).toBe(1);
    expect(vault.rename).toHaveBeenCalledTimes(1);
    expect(index.has('dossier/a.md')).toBe(true);
  });

  it('Google Doc link note (Budget.md locally, Budget on the drive): neither scan nor repair renames it', async () => {
    const doc = (id: string): MirrorEntry => ({ driveId: id, mimeType: 'application/vnd.google-apps.document', isFolder: false, hydrated: true, pinned: true });
    const { rcs, vault, drive } = await setup(
      [{ fileId: 'DOC', removed: false, name: 'Budget', parents: ['DIR'] }],
      async (i, s) => { await i.set('dir', folderEntry('DIR')); await i.set('dir/Budget.md', doc('DOC')); await s.setFileSynced('dir/Budget.md', true); },
    );
    await rcs.scan();
    drive.fileStatus.mockImplementation(async (id: string) =>
      (id === 'DIR' ? { gone: false, parents: ['REALROOT'], name: 'dir' } : { gone: false, parents: ['DIR'], name: 'Budget' }) as never);
    const r = await rcs.repair();
    expect(vault.rename).not.toHaveBeenCalled();
    expect(r.renamed).toBe(0);
  });

  it('repair: untracked local file identical to a drive file elsewhere → moved there and tracked, no duplicate', async () => {
    const content = new TextEncoder().encode('# hello').buffer;
    const { md5 } = await import('../util/md5');
    const sum = md5(content);
    const size = content.byteLength;
    const files = ['inbox/a.md', 'inbox/b.md', 'inbox/c.md', 'notes/local.md', 'twin1/d.md', 'twin2/d.md']
      .map((path) => ({ path, size })).concat([{ path: 'inbox/empty.md', size: 0 }]);
    const beforeLocalMove = vi.fn();
    const { rcs, vault, index, state, drive } = await setup([], async () => {}, 'CUR', { localFiles: () => files, beforeLocalMove });
    Object.assign(vault, {
      readBinary: vi.fn(async () => content),
      readText: vi.fn(async () => '# hello'),
      isEmptyFolder: vi.fn((p: string) => p === 'inbox'),
      remove: vi.fn(async () => {}),
    });
    let trackedAtRename = false;
    vault.rename.mockImplementation(async () => { trackedAtRename = index.has('Archive/a.md'); });
    Object.assign(drive, {
      findByNames: vi.fn(async () => [
        { id: 'A', name: 'a.md'.normalize('NFD'), mimeType: 'text/markdown', parents: ['ARCH'], md5Checksum: sum, headRevisionId: 'r1', size: String(size) },
        { id: 'B', name: 'b.md', mimeType: 'text/markdown', parents: ['ARCH'], md5Checksum: 'different', size: String(size) },
        { id: 'C1', name: 'c.md', mimeType: 'text/markdown', parents: ['ARCH'], md5Checksum: sum, size: String(size) },
        { id: 'C2', name: 'c.md', mimeType: 'text/markdown', parents: ['REALROOT'], md5Checksum: sum, size: String(size) },
        { id: 'D', name: 'd.md', mimeType: 'text/markdown', parents: ['ARCH'], md5Checksum: sum, size: String(size) },
        { id: 'E', name: 'empty.md', mimeType: 'text/markdown', parents: ['ARCH'], md5Checksum: 'd41d8cd98f00b204e9800998ecf8427e', size: '0' },
      ]),
    });
    drive.fileStatus.mockImplementation(async (id: string) =>
      (id === 'ARCH' ? { gone: false, parents: ['REALROOT'], name: 'Archive' } : { gone: true }) as never);
    const r = await rcs.repair();
    expect(r.relinked).toBe(1);
    expect(vault.rename).toHaveBeenCalledTimes(1);
    expect(vault.rename).toHaveBeenCalledWith('inbox/a.md', 'Archive/a.md');
    expect(trackedAtRename).toBe(true);
    expect(beforeLocalMove).toHaveBeenCalledWith('Archive/a.md');
    expect(index.get('Archive/a.md')).toMatchObject({ driveId: 'A', hydrated: true, md5Checksum: sum, headRevisionId: 'r1' });
    expect(index.get('Archive/a.md')?.syncedHash).toBeTruthy();
    expect(state.isSynced('Archive/a.md')).toBe(true);
    expect(index.has('inbox/b.md')).toBe(false); // different content: left alone
    expect(index.has('inbox/c.md')).toBe(false); // two identical copies: ambiguous, left alone
    expect(index.has('Archive/d.md')).toBe(false); // two identical local copies: left alone
    expect(index.has('Archive/empty.md')).toBe(false); // empty file: never matched
  });

  it('repair: more than 10 files to put back in place → left pending until approved', async () => {
    const content = new TextEncoder().encode('x').buffer;
    const { md5 } = await import('../util/md5');
    const sum = md5(content);
    const names = Array.from({ length: 11 }, (_, k) => `n${k}.md`);
    const run = async (approve: boolean) => {
      const { rcs, vault, drive } = await setup([], async () => {}, 'CUR', {
        localFiles: () => names.map((n) => ({ path: `inbox/${n}`, size: 1 })),
      });
      Object.assign(vault, { readBinary: vi.fn(async () => content) });
      Object.assign(drive, {
        findByNames: vi.fn(async () => names.map((n, k) => ({ id: `F${k}`, name: n, mimeType: 'image/png', parents: ['REALROOT'], md5Checksum: sum, size: '1' }))),
      });
      const r = await rcs.repair();
      return { r, vault, approved: approve ? await rcs.relink() : undefined };
    };
    const later = await run(false);
    expect(later.r).toMatchObject({ relinked: 0, relinkPending: 11 });
    expect(later.vault.rename).not.toHaveBeenCalled();
    const ok = await run(true);
    expect(ok.approved?.relinked).toBe(11);
    expect(ok.vault.rename).toHaveBeenCalledWith('inbox/n0.md', 'n0.md');
  });

  it('repair: more than 10 items gone from the drive → nothing trashed until approved, no dialog', async () => {
    const ids = Array.from({ length: 11 }, (_, k) => `GONE${k}`);
    const confirmMassDelete = vi.fn(async () => true);
    const { rcs, vault, index } = await setup([], async (i, s) => {
      for (const id of ids) { await i.set(`${id}.md`, fileEntry(id)); await s.setFileSynced(`${id}.md`, true); }
    }, 'CUR', { confirmMassDelete });
    const r = await rcs.repair();
    expect(r).toMatchObject({ removed: 0, removalPending: 11 });
    expect(confirmMassDelete).not.toHaveBeenCalled();
    expect(vault.trashToVault).not.toHaveBeenCalled();
    expect(await rcs.trashPending()).toBe(11);
    expect(vault.trashToVault).toHaveBeenCalledTimes(11);
    expect(index.paths()).toEqual([]);
  });

  it('repair: connection lost → thrown; resumed pass skips the items already checked', async () => {
    const { rcs, drive } = await setup([], async (i, s) => {
      await i.set('dir', folderEntry('DIR'));
      for (const [p, id] of [['dir/a.md', 'A'], ['dir/b.md', 'B']]) { await i.set(p, fileEntry(id)); await s.setFileSynced(p, true); }
    });
    let asleep = true;
    drive.fileStatus.mockImplementation(async (id: string) => {
      if (id === 'B' && asleep) throw new Error('Load failed');
      if (id === 'DIR') return { gone: false, parents: ['REALROOT'], name: 'dir' } as never;
      return { gone: false, parents: ['DIR'], name: id === 'A' ? 'a.md' : 'b.md' } as never;
    });
    const checked = new Set<string>();
    const opts = { skip: checked, onChecked: (id: string) => checked.add(id) };
    await expect(rcs.repair(opts)).rejects.toThrow('Load failed');
    expect(checked.has('A')).toBe(true);
    asleep = false;
    drive.fileStatus.mockClear();
    await rcs.repair(opts);
    expect(drive.fileStatus.mock.calls.map((c) => c[0])).toEqual(['B']);
  });
});

describe('working-folder transition drain', () => {
  it('finishes a delayed old-root scan before cleanup and rejects new reconciliation during the switch', async () => {
    let canRun = true; let release!: () => void; let started!: () => void;
    const begun = new Promise<void>(resolve => { started = resolve; });
    const f = await setup([{ fileId: 'OLD', removed: false, name: 'note.md', parents: ['DELAYED_PARENT'] }], async (index, state) => {
      await index.set('note.md', fileEntry('OLD')); await state.setFileSynced('note.md', true);
    }, 'CUR', { rootId: () => 'OLD_ROOT', canRun: () => canRun });
    f.drive.fileStatus.mockImplementation(async () => { started(); await new Promise<void>(resolve => { release = resolve; }); return { gone: true }; });
    const contents = new Map([['note.md', 'old content']]);
    f.vault.trashToVault.mockImplementation(async path => { contents.delete(path); });
    const scan = f.rcs.scan(); await begun; canRun = false;
    let switched = false;
    const switchRoot = (async () => {
      await f.rcs.whenIdle(); await f.index.clear();
      await f.index.set('note.md', fileEntry('NEW_ROOT_FILE')); contents.set('note.md', 'new content'); switched = true;
    })();
    const orphan = f.rcs.reconcileOrphans(['note.md']); void orphan.catch(() => undefined);
    await Promise.resolve(); expect(switched).toBe(false);
    release(); await Promise.all([scan, switchRoot]);
    await expect(orphan).rejects.toThrow('Working folder is changing');
    expect(switched).toBe(true); expect(f.index.get('note.md')?.driveId).toBe('NEW_ROOT_FILE');
    expect(contents.get('note.md')).toBe('new content');
    expect(f.vault.trashToVault).toHaveBeenCalledTimes(1);
  });
});


describe('remote deletion versus local edits', () => {
  it.each(['text', 'binary', 'missing baseline', 'unhydrated'])('keeps %s edits after restart without an outbox entry', async (kind) => {
    const path = kind === 'binary' ? 'a.pdf' : 'a.md';
    const t = await setup([{ fileId: 'A', removed: true }], async (i, s) => {
      await i.set(path, { ...fileEntry('A'), hydrated: kind !== 'unhydrated', syncedHash: kind === 'missing baseline' ? undefined : 'baseline',
        mimeType: kind === 'binary' ? 'application/pdf' : 'text/markdown', md5Checksum: 'baseline' });
      await s.setFileSynced(path, true);
    }, 'CUR', { vault: { rename: async () => {}, trashToVault: vi.fn(), exists: async () => true,
      readText: async () => 'offline edit', readBinary: async () => new Uint8Array([1, 2]).buffer } });
    await expect(t.rcs.scan()).rejects.toThrow(/local.*edit|conflict/i);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- this is a mock assertion
    expect(t.opts.vault.trashToVault).not.toHaveBeenCalled();
    expect(t.index.has(path)).toBe(true);
    expect(t.raw.pendingChanges).toHaveLength(1);
  });

  it('keeps a folder when a descendant is still in the push debounce queue', async () => {
    const t = await setup([{ fileId: 'DIR', removed: true }], async (i, s) => {
      await i.set('dir', folderEntry('DIR')); await i.set('dir/a.md', fileEntry('A'));
      await s.setFileSynced('dir/a.md', true);
    }, 'CUR', { hasPendingPush: p => p === 'dir/a.md' });
    await expect(t.rcs.scan()).rejects.toThrow(/local.*edit|conflict/i);
    expect(t.vault.trashToVault).not.toHaveBeenCalled(); expect(t.index.has('dir/a.md')).toBe(true);
  });
});


describe('remote removal safety boundaries', () => {
  it('preserves untracked local descendants when their remote parent is deleted', async () => {
    const trashToVault = vi.fn();
    const t = await setup([{ fileId: 'DIR', removed: true }], async i => { await i.set('dir', folderEntry('DIR')); }, 'CUR', {
      localFiles: () => [{ path: 'dir/new.md', size: 5 }],
      vault: { rename: async () => {}, trashToVault, exists: async () => true,
        readText: async () => 'local', readBinary: async () => new ArrayBuffer(5) },
    });
    await expect(t.rcs.scan()).rejects.toThrow('Deletion conflict');
    expect(trashToVault).not.toHaveBeenCalled(); expect(t.index.has('dir')).toBe(true);
  });

  it('keeps approved removals retryable when local edits temporarily block them', async () => {
    let dirty = true;
    const t = await setup([], async (i, s) => {
      for (let n = 0; n < 11; n++) {
        await i.set(`n${n}.md`, fileEntry(`GONE${n}`)); await s.setFileSynced(`n${n}.md`, true);
      }
    }, 'CUR', { hasPendingPush: () => dirty });
    const repair = await t.rcs.repair(); expect(repair.removalPending).toBe(11);
    await expect(t.rcs.trashPending()).rejects.toThrow('Deletion conflict');
    expect(t.vault.trashToVault).not.toHaveBeenCalled();
    dirty = false; expect(await t.rcs.trashPending()).toBe(11);
    expect(t.index.paths()).toEqual([]);
  });
});


describe('edits arriving during remote deletion validation', () => {
  it.each(['text', 'binary'])('preserves a %s edit made during its baseline read', async kind => {
    let pending = false;
    const path = kind === 'text' ? 'note.md' : 'note.pdf';
    const t = await setup([{ fileId: 'FILE', removed: true }], async (i, state) => {
      await i.set(path, { ...fileEntry('FILE'), mimeType: kind === 'text' ? 'text/plain' : 'application/pdf' });
      await state.setFileSynced(path, true);
    }, 'CUR', { hasPendingPush: () => pending });
    const changed = () => { pending = true; };
    t.vault.readText = async () => { changed(); return ''; };
    t.vault.readBinary = async () => { changed(); return new ArrayBuffer(0); };
    await expect(t.rcs.scan()).rejects.toThrow('Deletion conflict');
    expect(t.vault.trashToVault).not.toHaveBeenCalled(); expect(t.index.has(path)).toBe(true);
    expect(t.raw.pendingChanges).toHaveLength(1);
  });

  it('rechecks earlier descendants after reading the rest of a folder', async () => {
    let pending = false;
    const t = await setup([{ fileId: 'DIR', removed: true }], async (i, state) => {
      await i.set('dir', folderEntry('DIR'));
      for (const [path, id] of [['dir/a.md', 'A'], ['dir/b.md', 'B']]) {
        await i.set(path, fileEntry(id)); await state.setFileSynced(path, true);
      }
    }, 'CUR', { hasPendingPush: path => path === 'dir/a.md' && pending });
    t.vault.readText = async path => { if (path === 'dir/b.md') pending = true; return ''; };
    await expect(t.rcs.scan()).rejects.toThrow('Deletion conflict');
    expect(t.vault.trashToVault).not.toHaveBeenCalled(); expect(t.index.has('dir/a.md')).toBe(true);
  });

  it('rejects descendants created after the initial membership snapshot', async () => {
    const files = [{ path: 'dir/a.md', size: 0 }];
    const t = await setup([{ fileId: 'DIR', removed: true }], async i => {
      await i.set('dir', folderEntry('DIR')); await i.set('dir/a.md', fileEntry('A'));
    }, 'CUR', { localFiles: () => files });
    t.vault.readText = async () => { files.push({ path: 'dir/new.md', size: 1 }); return ''; };
    await expect(t.rcs.scan()).rejects.toThrow('Deletion conflict');
    expect(t.vault.trashToVault).not.toHaveBeenCalled(); expect(t.index.has('dir')).toBe(true);
  });

  it('rejects a local change even if its debounce has already cleared', async () => {
    let version = 0;
    const t = await setup([{ fileId: 'FILE', removed: true }], async i => {
      await i.set('note.md', fileEntry('FILE'));
    }, 'CUR', { localChangeVersion: () => version, hasPendingPush: () => false });
    t.vault.readText = async () => { version++; return ''; };
    await expect(t.rcs.scan()).rejects.toThrow('Deletion conflict');
    expect(t.vault.trashToVault).not.toHaveBeenCalled(); expect(t.index.has('note.md')).toBe(true);
  });

  it('holds the shared file lock through removal and untracking', async () => {
    const locks = new PathLocks();
    const t = await setup([{ fileId: 'FILE', removed: true }], async i => {
      await i.set('note.md', fileEntry('FILE'));
    }, 'CUR', { locks });
    let release!: () => void; let started!: () => void;
    const begun = new Promise<void>(resolve => { started = resolve; });
    t.vault.trashToVault.mockImplementation(async () => { started(); await new Promise<void>(resolve => { release = resolve; }); });
    const scan = t.rcs.scan(); await begun;
    let seen: boolean | undefined;
    const refresh = locks.run('note.md', async () => { seen = t.index.has('note.md'); });
    await Promise.resolve(); expect(seen).toBeUndefined();
    release(); await Promise.all([scan, refresh]); expect(seen).toBe(false);
  });
});
