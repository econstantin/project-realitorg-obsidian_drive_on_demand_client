import { describe, expect, it } from 'vitest';
import { SyncEngineV2 } from './engine';
import { SyncStore } from './store';
import { MockGoogleDrive } from './testing/mock-drive';
import { MemoryPersistence } from './testing/memory-persistence';
import { MockVault } from './testing/mock-vault';

async function inventory(count: number) {
  const drive = new MockGoogleDrive(); const disk = new MemoryPersistence();
  for (let i = 0; i < count; i++) await drive.file(`attachment-${i}.bin`, new Uint8Array([i % 256]));
  const binding = { accountId: 'account-1', rootId: drive.rootId, deviceId: 'device', vaultId: 'vault', epoch: 1 };
  const store = await SyncStore.open(disk, binding);
  const engine = new SyncEngineV2(store, drive, new MockVault(), binding, { configDir: '.obsidian', notesOnly: true });
  await engine.sync();
  return { drive, disk, store, engine };
}
describe('V2 work and persistence budgets', () => {
  it('keeps persisted inventory bytes linear and batches metadata-only planning', async () => {
    const small = await inventory(500); const large = await inventory(1000);
    expect(large.disk.bytes).toBeLessThan(small.disk.bytes * 2.3);
    expect(large.disk.commits).toBeLessThan(30);
    expect(large.drive.count('list')).toBe(10);
    expect(large.drive.count('download')).toBe(0);
    expect(large.store.count('dirty:')).toBe(0);
    const bytes = large.disk.bytes; const commits = large.disk.commits; const lists = large.drive.count('list');
    await large.engine.sync();
    expect(large.disk.bytes).toBe(bytes); expect(large.disk.commits).toBe(commits);
    expect(large.drive.count('list')).toBe(lists);
  });
});
