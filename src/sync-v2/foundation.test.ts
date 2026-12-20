import { describe, expect, it } from 'vitest';
import { SyncStore, type Transaction } from './store';
import type { Binding, RemoteFile } from './model';
import { included } from './model';
import { MemoryPersistence } from './testing/memory-persistence';
import { MockGoogleDrive } from './testing/mock-drive';
import { MemoryArtifacts } from './testing/memory-artifacts';

const binding: Binding = { accountId: 'account-1', rootId: 'root-folder', deviceId: 'device-1', vaultId: 'vault-1', epoch: 1 };
describe('V2 transactional foundation and API mock', () => {
  it('rejects corrupt or unsupported artifact metadata before cleanup can lose recovery files', async () => {
    const artifacts = new MemoryArtifacts(); const content = await artifacts.put(new Uint8Array([42]));
    for (const invalid of [{ ...content, fingerprint: 'corrupt-checksum' }, { ...content, artifact: 2 }, { ...content, size: -1 }]) {
      const disk = new MemoryPersistence(); const store = await SyncStore.open(disk, binding);
      await expect(store.transact(tx => tx.put('work:pending', { content: invalid }))).rejects.toThrow('reference');
      // A syntactically valid JSON row with invalid references must also prevent
      // startup indexing/GC after a disk corruption or unsupported schema restore.
      disk.records.set('work:pending', { content: invalid });
      await expect(SyncStore.open(disk, binding)).rejects.toThrow('reference');
      expect(await artifacts.read(content)).toEqual(new Uint8Array([42]));
    }
  });
  it('refuses incomplete/foreign ownership metadata without modifying recovery material', async () => {
    const disk = new MemoryPersistence(); disk.records.set('work:foreign', { bytes: [1, 2, 3] });
    await expect(SyncStore.open(disk, binding)).rejects.toThrow('metadata'); expect(disk.commits).toBe(0);
    disk.records.set('binding', binding);
    await expect(SyncStore.open(disk, binding)).rejects.toThrow('metadata');
    disk.records.set('schema', 2);
    await expect(SyncStore.open(disk, { ...binding, epoch: 2 })).rejects.toThrow('binding');
  });
  it('rejects asynchronous reducers before any partial commit', async () => {
    const disk = new MemoryPersistence(); const store = await SyncStore.open(disk, binding);
    const reducer = (async (tx: Transaction) => { tx.put('before', true); await Promise.resolve(); tx.put('after', true); }) as unknown as (tx: Transaction) => undefined;
    await expect(store.transact(reducer)).rejects.toThrow('synchronous');
    expect(disk.records.has('before')).toBe(false); expect(disk.records.has('after')).toBe(false);
  });
  it.each(['before', 'after'] as const)('requires reopen after %s-commit failure and recovers authoritative state', async failure => {
    const disk = new MemoryPersistence(); const store = await SyncStore.open(disk, binding);
    disk.failNext = failure;
    await expect(store.transact(tx => { tx.put('a', true); tx.put('b', true); })).rejects.toThrow();
    expect(() => store.get('a')).toThrow('reopen');
    const reopened = await SyncStore.open(disk, binding);
    expect(reopened.get('a')).toBe(failure === 'after' ? true : undefined);
    expect(reopened.get('b')).toBe(reopened.get('a'));
  });
  it('isolates caller mutations from pending writes and reads', async () => {
    const disk = new MemoryPersistence(); const store = await SyncStore.open(disk, binding);
    const value = { data: [1] };
    await store.transact(tx => tx.put('work:one', value)); value.data[0] = 99;
    const read = store.get<typeof value>('work:one')!; read.data[0] = 88;
    expect(store.get<typeof value>('work:one')!.data[0]).toBe(1);
  });
  it('rejects inline file bytes without changing metadata', async () => {
    const store = await SyncStore.open(new MemoryPersistence(), binding);
    await expect(store.transact(tx => tx.put('work:bytes', { data: new Uint8Array([1]) }))).rejects.toThrow('not metadata');
    expect(store.get('work:bytes')).toBeUndefined();
  });
  it('allows only one concurrent create at a pre-generated identity', async () => {
    const drive = new MockGoogleDrive(); const id = await drive.allocateId();
    const file: RemoteFile = { id, parentId: drive.rootId, name: 'note.md', kind: 'file', contentId: '' };
    const results = await Promise.allSettled([drive.create(file, new Uint8Array([1]), true), drive.create(file, new Uint8Array([2]), true)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(drive.revisions.get(id)).toHaveLength(1);
  });
  it('enforces retention limits across concurrent uploads', async () => {
    const drive = new MockGoogleDrive(); const id = await drive.file('note.md', 'base'); drive.retentionLimit = 1;
    const results = await Promise.allSettled([drive.upload(id, new Uint8Array([1]), true), drive.upload(id, new Uint8Array([2]), true)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(drive.revisions.get(id)?.filter(r => r.retained)).toHaveLength(1);
  });
  it('includes ordinary hidden content while excluding configured/system content', () => {
    expect(included('.draft.md', '.obsidian')).toBe(true);
    expect(included('.attachments/image.png', '.obsidian')).toBe(true);
    expect(included('.obsidian/plugins/data.json', '.obsidian')).toBe(false);
    expect(included('.git/config', '.obsidian')).toBe(false);
    expect(included('.trash/deleted.md', '.obsidian')).toBe(false);
    expect(included('custom/config.json', 'custom')).toBe(false);
    expect(included('../escape.md', '.obsidian')).toBe(false);
  });
});
