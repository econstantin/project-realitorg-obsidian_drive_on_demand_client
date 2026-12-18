import { expect, it, vi } from 'vitest';
import { MirrorIndex } from '../mirror/mirror-index';
import { SelectiveSyncState } from './selective-sync-state';
import { OutboxStore } from './outbox';
import { PushManager } from './push-manager';
import { PullManager } from './pull-manager';
import { CreateManager } from './create-manager';
import { RemoteChangeSync } from './remote-change-sync';
import { DriveClient } from '../drive/drive-client';
import { reindexPaths } from '../mirror/reindex';
import { hashContent } from '../util/content-hash';
import { md5 } from '../util/md5';
import type { VaultOps } from '../mirror/tree-mirror';

function adapter(seed: Record<string, unknown> = {}) {
  let data = seed;
  return { load: async () => data, save: async (d: Record<string, unknown>) => { data = d; } };
}
function file(id: string, content = 'base') {
  return { driveId: id, mimeType: 'text/markdown', isFolder: false, hydrated: true,
    pinned: true, syncedHash: hashContent(content), headRevisionId: 'r1' };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}
async function setup() {
  const index = new MirrorIndex(adapter()); const state = new SelectiveSyncState(adapter());
  await index.load(); await state.load();
  const drive = new DriveClient(async () => { throw new Error('Unexpected HTTP request'); }, async () => 'fixture');
  const vault: VaultOps = {
    exists: async () => true, createFolder: async () => {}, createStub: async () => {},
    writeText: async () => {}, writeBinary: async () => {}, readText: async () => 'base',
    readBinary: async () => new ArrayBuffer(0), remove: async () => {}, rename: async () => {},
    isEmptyFolder: () => false, listChildren: () => [],
  };
  return { index, state, drive, vault };
}

it.each([false, true])('reverted offline edit clears its retry and allows pulls (binary=%s)', async binary => {
  const { index, state, drive, vault } = await setup();
  await index.set('a', { ...file('A'), ...(binary ? { mimeType: 'application/pdf', md5Checksum: md5(new ArrayBuffer(0)) } : {}) });
  await state.setFileSynced('a', true);
  const outbox = new OutboxStore(adapter()); await outbox.load(); await outbox.add('a');
  const revision = vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r1' });
  const push = new PushManager({ index, state, outbox, vault, drive });
  const pull = new PullManager({ index, state, vault, drive, hasLocalPending: p => push.hasPending(p) });
  await push.flushPending(); await pull.refreshFile('a');
  expect(outbox.has('a')).toBe(false); expect(revision).toHaveBeenCalledOnce();
});

it('retries an offline rename after restart without creating a second identity', async () => {
  const { index, state, drive, vault } = await setup();
  await index.set('old.md', file('ORIGINAL')); await state.setFileSynced('old.md', true);
  const move = vi.spyOn(drive, 'moveFile').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  const create = vi.spyOn(drive, 'createFile');
  const persistence = adapter();
  const options = { index, state, drive, vault, adapter: persistence, rootId: () => 'ROOT', autoUpload: () => true };
  const first = new CreateManager(options); await first.load();
  await expect(first.handleRename('old.md', 'new.md', false)).rejects.toThrow('offline');
  const resumed = new CreateManager(options); await resumed.load();
  expect(await resumed.handleCreate('new.md', false)).toBe('skipped');
  await resumed.flushRenames();
  expect(index.get('new.md')?.driveId).toBe('ORIGINAL'); expect(index.has('old.md')).toBe(false);
  expect(move).toHaveBeenCalledTimes(2); expect(create).not.toHaveBeenCalled();
  expect((await persistence.load()).renames).toEqual([]);
});

it('pulls a child edit after its parent is renamed in the same change page', async () => {
  const { index, state } = await setup();
  await index.set('old', { ...file('F'), isFolder: true, mimeType: 'application/vnd.google-apps.folder' });
  await index.set('old/a.md', file('A')); await state.setFileSynced('old/a.md', true);
  const pull = { refreshFile: vi.fn(async () => {}) };
  const persistence = adapter({ changesToken: 'CUR' });
  const sync = new RemoteChangeSync({ index, state, adapter: persistence, rootId: () => 'ROOT',
    drive: { getRootFolderId: async () => 'ROOT', getStartPageToken: async () => 'CUR', fileStatus: async () => ({ gone: true }),
      listChanges: async () => ({ changes: [{ fileId: 'F', removed: false, name: 'new', parents: ['ROOT'] },
        { fileId: 'A', removed: false, name: 'a.md', parents: ['F'] }], newStartPageToken: 'NEXT' }) },
    vault: { rename: async () => {}, trashToVault: async () => {} }, pull });
  await sync.load(); await sync.scan();
  expect(pull.refreshFile).toHaveBeenCalledWith('new/a.md');
  expect((await persistence.load()).changesToken).toBe('NEXT');
});

it('coalesces consecutive offline renames and refuses retries under another root', async () => {
  const { index, state, drive, vault } = await setup();
  await index.set('a.md', file('A')); await state.setFileSynced('a.md', true);
  const move = vi.spyOn(drive, 'moveFile').mockRejectedValue(new Error('offline'));
  let root = 'ROOT';
  const manager = new CreateManager({ index, state, drive, vault, adapter: adapter(), rootId: () => root, autoUpload: () => true });
  await expect(manager.handleRename('a.md', 'b.md', false)).rejects.toThrow('offline');
  await expect(manager.handleRename('b.md', 'c.md', false)).rejects.toThrow('offline');
  expect(manager.pendingRenameCount()).toBe(1);
  root = 'OTHER'; move.mockClear();
  await expect(manager.flushRenames()).rejects.toThrow('another working folder');
  expect(move).not.toHaveBeenCalled();
  root = 'ROOT'; move.mockResolvedValue(undefined);
  await manager.flushRenames();
  expect(move).toHaveBeenCalledWith('A', { name: 'c.md', addParentId: 'ROOT' });
  expect(index.get('c.md')?.driveId).toBe('A');
  expect(manager.pendingRenameCount()).toBe(0);
});

it.each([false, true])('does not commit an upload baseline into a reused path (binary=%s)', async binary => {
  const { index, state, drive, vault } = await setup();
  await index.set('a', { ...file('OLD'), ...(binary ? { mimeType: 'application/pdf', md5Checksum: 'different' } : {}) });
  await state.setFileSynced('a', true); vault.readText = async () => 'old edited';
  vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r1' });
  const started = deferred(); const finish = deferred();
  vi.spyOn(drive, 'updateText').mockImplementation(async () => { started.resolve(); await finish.promise; return 'OLD-r2'; });
  vi.spyOn(drive, 'updateBinary').mockImplementation(async () => { started.resolve(); await finish.promise; return { headRevisionId: 'OLD-r2', md5Checksum: 'old-checksum' }; });
  const push = new PushManager({ index, state, drive, vault });
  const pending = push.flush('a'); await started.promise;
  await reindexPaths(index, state, 'a', 'b');
  const replacement = file('NEW', 'new content');
  await index.set('a', replacement); await state.setFileSynced('a', true);
  finish.resolve(); await pending;
  expect(index.get('a')).toEqual(file('NEW', 'new content'));
});
