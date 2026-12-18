import { describe, it, expect, vi } from 'vitest';
import { LocalDeleteRelay, RecentRemovals, topLevel, type LocalDeleteRelayOptions } from './delete-relay';
import { MirrorIndex, type MirrorEntry } from '../mirror/mirror-index';
import { SelectiveSyncState } from './selective-sync-state';
import type { PersistAdapter } from '../auth/token-store';

function ad(): PersistAdapter {
  const raw: Record<string, unknown> = {};
  return { async load() { return raw; }, async save(d) { Object.keys(raw).forEach((k) => delete raw[k]); Object.assign(raw, d); } };
}
const fileEntry = (driveId: string): MirrorEntry => ({ driveId, mimeType: 'text/markdown', isFolder: false, hydrated: true, pinned: true });
const folderEntry = (driveId: string): MirrorEntry => ({ driveId, mimeType: 'application/vnd.google-apps.folder', isFolder: true, hydrated: true, pinned: true });

async function setup(extra: Partial<LocalDeleteRelayOptions> = {}) {
  const index = new MirrorIndex(ad()); await index.load();
  const state = new SelectiveSyncState(ad()); await state.load();
  await index.set('dir', folderEntry('DIR'));
  await index.set('dir/a.md', fileEntry('A'));
  await index.set('dir/b.md', fileEntry('B'));
  await state.setFolderFull('dir', ['dir/a.md', 'dir/b.md'], [], true);
  const drive = { trashFile: vi.fn(async (_id: string, _baseline?: { headRevisionId?: string; md5Checksum?: string }) => {}) };
  const removals = new RecentRemovals();
  const confirmMass = vi.fn(async () => true);
  const relay = new LocalDeleteRelay({
    index, state, drive, confirmMass, isPluginRemoval: (p) => removals.covers(p), ...extra,
  });
  return { index, state, drive, removals, confirmMass, relay };
}

describe('topLevel', () => {
  it('keeps the paths that are not under any other, without duplicates', () => {
    expect(topLevel(['a/b', 'a', 'c', 'c', 'ab'])).toEqual(['a', 'c', 'ab']);
  });
});

describe('RecentRemovals', () => {
  it('covers the marked path and its subtree, not a neighbour with a similar prefix', () => {
    const r = new RecentRemovals();
    r.mark('dir');
    expect(r.covers('dir')).toBe(true);
    expect(r.covers('dir/a.md')).toBe(true);
    expect(r.covers('dir2/a.md')).toBe(false);
  });

  it('the mark expires', () => {
    let now = 0;
    const r = new RecentRemovals(() => now, 1000);
    r.mark('a.md');
    now = 1001;
    expect(r.covers('a.md')).toBe(false);
  });
});

describe('LocalDeleteRelay', () => {
  it('local deletion of a tracked file → Drive trash, no longer tracked, parent stays full', async () => {
    const { relay, drive, index, state } = await setup();
    relay.onDelete('dir/a.md');
    await relay.flush();
    expect(drive.trashFile).toHaveBeenCalledWith('A', { headRevisionId: undefined, md5Checksum: undefined });
    expect(index.has('dir/a.md')).toBe(false);
    expect(state.isSynced('dir/a.md')).toBe(false);
    expect(state.folderState('dir')).toBe('checked');
  });

  it('deleted folder → guarded file deletions, preserving the remote container', async () => {
    const { relay, drive, index } = await setup();
    relay.onDelete('dir/a.md');
    relay.onDelete('dir/b.md');
    relay.onDelete('dir');
    await relay.flush();
    expect(drive.trashFile.mock.calls.map(c => c[0])).toEqual(['A', 'B']);
    expect(index.paths()).toEqual([]);
  });

  it('deletion made by the plugin (unsyncing) → never sent to Drive', async () => {
    const { relay, drive, removals, index } = await setup();
    removals.mark('dir'); // like ObsidianVaultOps.remove before deleting
    relay.onDelete('dir/a.md');
    relay.onDelete('dir');
    await relay.flush();
    expect(drive.trashFile).not.toHaveBeenCalled();
    expect(index.has('dir')).toBe(true); // the caller (unsync) manages the index itself
  });

  it('untracked item → ignored', async () => {
    const { relay, drive } = await setup();
    relay.onDelete('ailleurs/x.md');
    await relay.flush();
    expect(drive.trashFile).not.toHaveBeenCalled();
  });

  it('more than 10 items refused → nothing on Drive, no longer tracked', async () => {
    const confirmMass = vi.fn(async () => false);
    const { relay, drive, index } = await setup({ confirmMass });
    for (let k = 0; k < 11; k++) await index.set(`n${k}.md`, fileEntry(`N${k}`));
    for (let k = 0; k < 11; k++) relay.onDelete(`n${k}.md`);
    await relay.flush();
    expect(confirmMass).toHaveBeenCalledWith(11);
    expect(drive.trashFile).not.toHaveBeenCalled();
    expect(index.has('n0.md')).toBe(false);
  });

  it('10 items → no confirmation', async () => {
    const { relay, drive, index, confirmMass } = await setup();
    for (let k = 0; k < 10; k++) await index.set(`n${k}.md`, fileEntry(`N${k}`));
    for (let k = 0; k < 10; k++) relay.onDelete(`n${k}.md`);
    await relay.flush();
    expect(confirmMass).not.toHaveBeenCalled();
    expect(drive.trashFile).toHaveBeenCalledTimes(10);
  });

  it('Drive failure (offline) → reported, the file stays on Drive', async () => {
    const onError = vi.fn();
    const drive = { trashFile: vi.fn(async () => { throw new Error('offline'); }) };
    const { relay } = await setup({ drive, onError });
    relay.onDelete('dir/a.md');
    await expect(relay.flush()).rejects.toThrow('offline');
    expect(onError).toHaveBeenCalledWith('dir/a.md', expect.any(Error));
  });
});


describe('durable deletion retry', () => {
  it('retains IDs and retries after a restart without deleting a recreated different-ID file', async () => {
    let disk: Record<string, unknown> = {};
    const adapter: PersistAdapter = { load: async () => disk, save: async d => { disk = structuredClone(d); } };
    let online = false;
    const calls: string[] = [];
    const drive = { trashFile: async (id: string) => { calls.push(id); if (!online) throw new Error('offline'); } };
    const first = await setup({ drive, adapter, rootId: () => 'ROOT' });
    first.relay.onDelete('dir/a.md');
    await expect(first.relay.flush()).rejects.toThrow('offline');
    expect(first.index.get('dir/a.md')?.driveId).toBe('A');
    expect(first.relay.isPending('A')).toBe(true);
    await first.index.set('dir/a.md', fileEntry('NEW'));
    const next = new LocalDeleteRelay({ index: first.index, state: first.state, drive, adapter,
      rootId: () => 'ROOT', isPluginRemoval: () => false, confirmMass: async () => true });
    await next.load(); online = true; await next.flush();
    expect(calls).toEqual(['A', 'A']);
    expect(first.index.get('dir/a.md')?.driveId).toBe('NEW');
    expect(next.pendingCount()).toBe(0);
  });

  it('does not replay pending IDs under a different working root', async () => {
    let root = 'OLD';
    const first = await setup({ rootId: () => root });
    first.relay.onDelete('dir/a.md'); root = 'NEW';
    await expect(first.relay.flush()).rejects.toThrow('working folder');
    expect(first.drive.trashFile).not.toHaveBeenCalled();
  });
});


describe('deletion durability boundaries', () => {
  it('never sends a deletion before its IDs have been persisted', async () => {
    const first = await setup({ adapter: { load: async () => ({}), save: async () => { throw new Error('disk full'); } } });
    first.relay.onDelete('dir/a.md');
    await expect(first.relay.flush()).rejects.toThrow('disk full');
    expect(first.drive.trashFile).not.toHaveBeenCalled();
    expect(first.index.get('dir/a.md')?.driveId).toBe('A');
  });

  it('retains a recreated child with a different ID when a folder deletion is acknowledged', async () => {
    let online = false;
    const first = await setup({ drive: { trashFile: async () => { if (!online) throw new Error('offline'); } } });
    first.relay.onDelete('dir');
    await expect(first.relay.flush()).rejects.toThrow('offline');
    await first.index.set('dir/a.md', fileEntry('NEW_CHILD'));
    online = true; await first.relay.flush();
    expect(first.index.get('dir/a.md')?.driveId).toBe('NEW_CHILD');
    expect(first.state.isSynced('dir/a.md')).toBe(true);
    expect(first.relay.pendingCount()).toBe(0);
  });
});

describe('deletion versus edits on another device', () => {
  it('persists the original baseline across restart, cancels a conflicted deletion, and permits rediscovery', async () => {
    const { DeletionConflictError } = await import('../drive/drive-client');
    const adapter = ad();
    const first = await setup({ adapter, drive: { trashFile: async () => { throw new Error('offline'); } } });
    await first.index.set('dir/a.md', { ...fileEntry('A'), headRevisionId: 'r1', md5Checksum: 'base' });
    first.relay.onDelete('dir/a.md');
    await expect(first.relay.flush()).rejects.toThrow('offline');
    // Another device edits while this device is offline. A newer mirror entry
    // must not replace the baseline captured when deletion was requested.
    await first.index.set('dir/a.md', { ...fileEntry('A'), headRevisionId: 'r2', md5Checksum: 'edited' });
    const onConflict = vi.fn();
    const trashFile = vi.fn(async () => { throw new DeletionConflictError('remote edit'); });
    const next = new LocalDeleteRelay({ adapter, index: first.index, state: first.state,
      drive: { trashFile }, isPluginRemoval: () => false, confirmMass: async () => true, onConflict });
    await next.load(); await next.flush();
    expect(trashFile).toHaveBeenCalledWith('A', { headRevisionId: 'r1', md5Checksum: 'base' });
    expect(onConflict).toHaveBeenCalledWith('dir/a.md', expect.any(DeletionConflictError));
    expect(next.isPending('A')).toBe(false);
    expect(first.index.has('dir/a.md')).toBe(false); // the current remote version can be downloaded
    expect((await adapter.load()).deletions).toEqual([]);
  });

  it('never recursively trashes a folder, including children created after its snapshot', async () => {
    const t = await setup();
    t.relay.onDelete('dir');
    // New remote children are intentionally not in the tombstone. Deleting the
    // parent would trash them too, regardless of its metadata revision.
    await t.index.set('dir/new.md', fileEntry('NEW'));
    await t.relay.flush();
    expect(t.drive.trashFile.mock.calls.map(([id]) => id)).toEqual(['A', 'B']);
    expect(t.index.get('dir/new.md')?.driveId).toBe('NEW');
  });

  it('records per-file success before retrying a partially deleted folder', async () => {
    let fail = true;
    const calls: string[] = [];
    const drive = { trashFile: async (id: string) => { calls.push(id); if (id === 'B' && fail) throw new Error('offline'); } };
    const adapter = ad(); const t = await setup({ drive, adapter });
    t.relay.onDelete('dir'); await expect(t.relay.flush()).rejects.toThrow('offline');
    const next = new LocalDeleteRelay({ adapter, index: t.index, state: t.state, drive,
      isPluginRemoval: () => false, confirmMass: async () => true });
    await next.load(); fail = false; await next.flush();
    expect(calls).toEqual(['A', 'B', 'B']); expect(next.pendingCount()).toBe(0);
  });
});


it('requires mass-delete approval for a single folder containing more than ten files', async () => {
  const confirmMass = vi.fn(async () => false);
  const t = await setup({ confirmMass });
  for (let n = 0; n < 11; n++) await t.index.set(`dir/n${n}.md`, fileEntry(`N${n}`));
  t.relay.onDelete('dir'); await t.relay.flush();
  expect(confirmMass).toHaveBeenCalledWith(13); // two existing files plus eleven new ones
  expect(t.drive.trashFile).not.toHaveBeenCalled();
});

it('propagates deletion after editing and pushing a downloaded note without a false conflict', async () => {
  const { DriveClient } = await import('../drive/drive-client');
  const { PushManager } = await import('./push-manager');
  const { hashContent } = await import('../util/content-hash');
  const { md5 } = await import('../util/md5');
  const bytes = (text: string) => new TextEncoder().encode(text).buffer;
  let remote = 'downloaded'; let revision = 'r1'; let trashed = false;
  const drive = new DriveClient(async request => {
    if (request.method === 'PATCH') {
      if (request.url.includes('/upload/')) { remote = request.body as string; revision = 'r2'; }
      else trashed = true;
    }
    const data = { id: 'A', headRevisionId: revision, md5Checksum: md5(bytes(remote)),
      etag: '"current"', mimeType: 'text/markdown', labels: { trashed } };
    return { status: 200, text: JSON.stringify(data), json: <T>() => data as T };
  }, async () => 'fixture-token');
  const onConflict = vi.fn();
  const t = await setup({ drive, onConflict });
  await t.index.set('dir/a.md', { ...fileEntry('A'), syncedHash: hashContent(remote),
    headRevisionId: revision, md5Checksum: md5(bytes(remote)) });
  const vault = { readText: async () => 'edited', readBinary: async () => bytes('edited'), exists: async () => true,
    writeText: async () => {}, writeBinary: async () => {}, createFolder: async () => {}, createStub: async () => {},
    remove: async () => {}, rename: async () => {}, isEmptyFolder: () => false, listChildren: () => [] };
  await new PushManager({ vault, drive, index: t.index, state: t.state }).flush('dir/a.md');
  expect(remote).toBe('edited'); expect(t.index.get('dir/a.md')?.headRevisionId).toBe('r2');
  t.relay.onDelete('dir/a.md'); await t.relay.flush();
  expect(trashed).toBe(true); expect(onConflict).not.toHaveBeenCalled();
  expect(t.index.has('dir/a.md')).toBe(false); expect(t.relay.pendingCount()).toBe(0);
});
