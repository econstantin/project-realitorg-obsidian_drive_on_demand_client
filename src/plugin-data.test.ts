import { describe, it, expect } from 'vitest';
import { PluginDataStore, keyedAdapter, quarantineUnboundSyncState } from './plugin-data';

function backing() {
  const disk: { blob: Record<string, unknown> | null } = { blob: null };
  return {
    disk,
    load: async () => disk.blob,
    save: async (d: Record<string, unknown>) => { disk.blob = JSON.parse(JSON.stringify(d)) as Record<string, unknown>; },
  };
}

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
