import { describe, it, expect } from 'vitest';
import { PluginDataStore, keyedAdapter, quarantineUnboundSyncState, migrateFolderSyncPermissions, bindOperationalDevice } from './plugin-data';

function backing() {
  const disk: { blob: Record<string, unknown> | null } = { blob: null };
  return {
    disk,
    load: async () => disk.blob,
    save: async (d: Record<string, unknown>) => { disk.blob = JSON.parse(JSON.stringify(d)) as Record<string, unknown>; },
  };
}

describe('operational device provenance', () => {
  it('stamps a legacy desktop ledger without losing pending operations', async () => {
    const b = backing(); b.disk.blob = { pendingDeletes: { deletions: ['fixture'] }, rt: { rt: 'fixture' } };
    const store = new PluginDataStore(b.load, b.save); await store.init();
    await bindOperationalDevice(store, 'desktop-fixture', true);
    expect(b.disk.blob).toEqual({ deviceInstallationId: 'desktop-fixture', pendingDeletes: { deletions: ['fixture'] }, rt: { rt: 'fixture' } });
  });
  it('refuses another device’s ledger without modifying its durable retries or credentials', async () => {
    const b = backing(); b.disk.blob = { deviceInstallationId: 'desktop-fixture', pendingDeletes: { deletions: ['fixture'] } };
    const original = structuredClone(b.disk.blob); const store = new PluginDataStore(b.load, b.save); await store.init();
    await expect(bindOperationalDevice(store, 'mobile-fixture', false)).rejects.toThrow('another device');
    expect(b.disk.blob).toEqual(original);
  });
  it('refuses untagged legacy state on mobile but allows a fresh mobile installation', async () => {
    const b = backing(); b.disk.blob = { rt: { rt: 'fixture-desktop' } };
    const store = new PluginDataStore(b.load, b.save); await store.init();
    await expect(bindOperationalDevice(store, 'mobile-fixture', false)).rejects.toThrow('Legacy plugin data');
    b.disk.blob = {}; await store.init(); await bindOperationalDevice(store, 'mobile-fixture', false);
    expect(b.disk.blob).toEqual({ deviceInstallationId: 'mobile-fixture' });
  });
});

describe('PluginDataStore + keyedAdapter', () => {
  it('quarantines legacy account-dependent metadata before managers load, preserving notes and credentials', async () => {
    const b = backing();
    b.disk.blob = { mirror: { entries: { 'local.md': { driveId: 'OLD_ACCOUNT_FILE' } } },
      sync: { syncedFiles: ['local.md'] }, outbox: { pending: ['local.md'] },
      workingRoot: { workingRoot: { id: 'OLD_ROOT' } }, scheduler: { changesToken: 'OLD_CURSOR' },
      pendingDeletes: { entries: [{ id: 'OLD_FILE' }] }, rt: { value: 'fixture-token' }, prefs: { autoUpload: true, lastAutoCheckAt: 123 } };
    const store = new PluginDataStore(b.load, b.save); await store.init();
    expect(await quarantineUnboundSyncState(store)).toBe(true);
    expect(store.get().mirror).toBeUndefined(); expect(store.get().outbox).toBeUndefined();
    expect(store.get().pendingDeletes).toBeUndefined(); expect(store.get().workingRoot).toBeUndefined();
    expect(store.get().rt).toEqual({ value: 'fixture-token' });
    expect(store.get().prefs).toEqual({ autoUpload: false });
    expect(store.get().unboundSyncSnapshots).toHaveLength(1);
    expect(store.get().unboundSyncSnapshots).toHaveProperty([0, 'outbox', 'pending'], ['local.md']);
    const indexAdapter = keyedAdapter(store, 'mirror');
    expect(await indexAdapter.load()).toEqual({});
    expect(await quarantineUnboundSyncState(store)).toBe(false);
    expect(store.get().unboundSyncSnapshots).toHaveLength(1);
    // This migration has no vault/filesystem dependency, so local file content is never touched.
  });

  it('preserves bound same-account metadata and leaves an empty fresh vault alone', async () => {
    for (const blob of [{}, { accountBinding: { accountId: 'A' }, mirror: { entries: { x: { driveId: 'ID' } } } }]) {
      const store = new PluginDataStore(async () => blob, async () => {}); await store.init();
      const before = JSON.stringify(store.get());
      expect(await quarantineUnboundSyncState(store)).toBe(false);
      expect(JSON.stringify(store.get())).toBe(before);
    }
  });

  it('two adapters share the blob without clobbering each other', async () => {
    const b = backing();
    const store = new PluginDataStore(b.load, b.save);
    await store.init();

    const rt = keyedAdapter(store, 'rt');
    const mirror = keyedAdapter(store, 'mirror');

    const rtData = await rt.load();
    rtData['value'] = 'token';
    await rt.save(rtData);

    const mData = await mirror.load();
    mData['x'] = 1;
    await mirror.save(mData);

    // disk contains BOTH sub-objects
    expect(b.disk.blob).toEqual({ rt: { value: 'token' }, mirror: { x: 1 } });
  });

  it('init reads the existing blob', async () => {
    const b = backing();
    b.disk.blob = { rt: { value: 'v' } };
    const store = new PluginDataStore(b.load, b.save);
    await store.init();
    expect(keyedAdapter(store, 'rt')).toBeDefined();
    expect(await keyedAdapter(store, 'rt').load()).toEqual({ value: 'v' });
  });
});

describe('folder authorization migration', () => {
  it('quarantines old sync state before load while preserving the account owner and local recovery metadata', async () => {
    const b = backing(); b.disk.blob = { accountBinding: { accountId: 'SAME_ACCOUNT' }, rt: { rt: 'fixture-old' },
      mirror: { entries: { 'note.md': { driveId: 'OLD' } } }, pendingDeletes: { deletions: [{ driveId: 'OLD' }] },
      outbox: { pending: ['note.md'] }, treeCache: { folders: { root: ['old'] } }, prefs: { autoUpload: true, lastAutoCheckAt: 123 } };
    const store = new PluginDataStore(b.load, b.save); await store.init();
    expect(await migrateFolderSyncPermissions(store)).toBe(true);
    expect(store.get().accountBinding).toEqual({ accountId: 'SAME_ACCOUNT' });
    expect(store.get().rt).toBeUndefined(); expect(store.get().pendingDeletes).toBeUndefined(); expect(store.get().mirror).toBeUndefined();
    expect(store.get().prefs).toEqual({ autoUpload: false });
    expect(store.get().legacyDrivePermissionSnapshots).toHaveProperty([0, 'outbox', 'pending'], ['note.md']);
    expect(await migrateFolderSyncPermissions(store)).toBe(false);
  });
  it('preserves a verified narrow connection and its state', async () => {
    const b = backing(); b.disk.blob = { rt: { rt: 'fixture', scope: 'https://www.googleapis.com/auth/drive' }, mirror: { entries: { note: 'ID' } } };
    const store = new PluginDataStore(b.load, b.save); await store.init();
    expect(await migrateFolderSyncPermissions(store)).toBe(false); expect(store.get().mirror).toEqual({ entries: { note: 'ID' } });
  });
  it('preserves folder-sync state across disconnect and restart, without repeated quarantine', async () => {
    const b = backing(); const store = new PluginDataStore(b.load, b.save); await store.init();
    expect(await migrateFolderSyncPermissions(store)).toBe(false);
    store.get().rt = {}; store.get().mirror = { entries: { note: 'NARROW_ID' } };
    await store.persist();
    const restarted = new PluginDataStore(b.load, b.save); await restarted.init();
    expect(await migrateFolderSyncPermissions(restarted)).toBe(false);
    expect(restarted.get().mirror).toEqual({ entries: { note: 'NARROW_ID' } });
  });
});


it('archives the per-file experiment instead of reusing its virtual-root metadata', async () => {
  const b = backing(); b.disk.blob = { drivePermissionModel: 'selected-files-v1',
    accountBinding: { accountId: 'SAME' }, rt: { rt: 'fixture', scope: 'https://www.googleapis.com/auth/drive.file' },
    mirror: { entries: { note: 'ID' } } };
  const store = new PluginDataStore(b.load, b.save); await store.init();
  expect(await migrateFolderSyncPermissions(store)).toBe(true);
  expect(store.get().rt).toBeUndefined(); expect(store.get().mirror).toBeUndefined();
  expect(store.get().accountBinding).toEqual({ accountId: 'SAME' });
});
