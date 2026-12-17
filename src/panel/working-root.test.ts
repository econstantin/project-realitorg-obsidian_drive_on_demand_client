import { describe, it, expect, vi } from 'vitest';
import { WorkingRootStore, changeWorkingRoot } from './working-root';
import { MirrorIndex } from '../mirror/mirror-index';
import { SelectiveSyncState } from './selective-sync-state';
import { SyncEngine } from './sync-engine';
import { LocalDeleteRelay } from './delete-relay';
import type { PersistAdapter } from '../auth/token-store';

function ad() {
  const raw: Record<string, unknown> = {};
  const a: PersistAdapter = {
    async load() { return raw; },
    async save(d) { Object.keys(raw).forEach((k) => delete raw[k]); Object.assign(raw, d); },
  };
  return { a, raw };
}

describe('WorkingRootStore', () => {
  it('by default: Drive root (id "root", no working folder)', async () => {
    const { a } = ad();
    const s = new WorkingRootStore(a);
    await s.load();
    expect(s.get()).toBeNull();
    expect(s.rootId()).toBe('root');
    expect(s.isCustom()).toBe(false);
  });

  it('set persists the working folder (id + name) and makes it active', async () => {
    const { a, raw } = ad();
    const s = new WorkingRootStore(a);
    await s.load();
    await s.set('FOLDER_ID', 'Projets');
    expect(s.get()).toEqual({ id: 'FOLDER_ID', name: 'Projets' });
    expect(s.rootId()).toBe('FOLDER_ID');
    expect(s.isCustom()).toBe(true);
    // persisted under the workingRoot key
    expect(raw.workingRoot).toEqual({ id: 'FOLDER_ID', name: 'Projets' });
  });

  it('reload reloads the persisted working folder', async () => {
    const { a } = ad();
    const s1 = new WorkingRootStore(a);
    await s1.load();
    await s1.set('F2', 'Docs');
    const s2 = new WorkingRootStore(a);
    await s2.load();
    expect(s2.get()).toEqual({ id: 'F2', name: 'Docs' });
    expect(s2.rootId()).toBe('F2');
  });

  it('reset goes back to the Drive root', async () => {
    const { a, raw } = ad();
    const s = new WorkingRootStore(a);
    await s.load();
    await s.set('F3', 'Truc');
    await s.reset();
    expect(s.get()).toBeNull();
    expect(s.rootId()).toBe('root');
    expect(raw.workingRoot ?? null).toBeNull();
  });

  it('ignores a malformed persisted value (falls back to root)', async () => {
    const { a, raw } = ad();
    raw.workingRoot = { id: 42 }; // malformed (non-string id, no name)
    const s = new WorkingRootStore(a);
    await s.load();
    expect(s.get()).toBeNull();
    expect(s.rootId()).toBe('root');
  });
});


describe('working-root transition', () => {
  it('drains pending deletes under the old root even with no selected files', async () => {
    const store = new WorkingRootStore(ad().a); await store.load(); await store.set('OLD', 'old');
    const index = new MirrorIndex(ad().a); await index.load();
    const state = new SelectiveSyncState(ad().a); await state.load();
    await index.set('deleted', { driveId: 'OLD_FOLDER', mimeType: 'application/vnd.google-apps.folder', isFolder: true, hydrated: true, pinned: true });
    let online = false;
    const trashFile = vi.fn(async (id: string) => {
      expect(id).toBe('OLD_FOLDER'); expect(store.rootId()).toBe('OLD');
      if (!online) throw new Error('offline');
    });
    const relay = new LocalDeleteRelay({ index, state, drive: { trashFile }, adapter: ad().a,
      rootId: () => store.rootId(), isPluginRemoval: () => false, confirmMass: async () => true });
    relay.onDelete('deleted');
    const engine = new SyncEngine({} as never, index, {} as never, {} as never, state);
    const options = { syncedCount: state.allSynced().length, confirm: vi.fn(async () => true),
      cleanup: async () => { await relay.flush(); await engine.unsyncAll(); } };
    await expect(changeWorkingRoot(store, { id: 'NEW', name: 'new' }, options)).rejects.toThrow('offline');
    expect(store.rootId()).toBe('OLD'); expect(relay.isPending('OLD_FOLDER')).toBe(true);
    online = true;
    expect(await changeWorkingRoot(store, { id: 'NEW', name: 'new' }, options)).toBe(true);
    expect(store.rootId()).toBe('NEW'); expect(relay.pendingCount()).toBe(0);
    expect(index.paths()).toEqual([]); expect(options.confirm).not.toHaveBeenCalled();
  });

  it('cleans empty-folder metadata before switching even without selected files', async () => {
    const store = new WorkingRootStore(ad().a); await store.load();
    await store.set('OLD', 'old');
    const confirm = vi.fn(async () => true);
    const index = new MirrorIndex(ad().a); await index.load();
    const state = new SelectiveSyncState(ad().a); await state.load();
    await index.set('empty', { driveId: 'OLD_EMPTY_FOLDER', mimeType: 'application/vnd.google-apps.folder', isFolder: true, hydrated: true, pinned: true });
    await state.setFolderFull('empty', [], [], true);
    const engine = new SyncEngine({} as never, index, {} as never, {} as never, state);
    const cleanup = vi.fn(async () => { expect(store.rootId()).toBe('OLD'); await engine.unsyncAll(); });
    expect(await changeWorkingRoot(store, { id: 'NEW', name: 'new' }, { syncedCount: state.allSynced().length, confirm, cleanup })).toBe(true);
    expect(index.paths()).toEqual([]); expect(state.allFullFolders()).toEqual([]);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled(); expect(store.rootId()).toBe('NEW');
  });

  it('does nothing for the same root or a declined confirmation', async () => {
    const store = new WorkingRootStore(ad().a); await store.load();
    const confirm = vi.fn(async () => false); const cleanup = vi.fn(async () => {});
    expect(await changeWorkingRoot(store, null, { syncedCount: 0, confirm, cleanup })).toBe(false);
    expect(await changeWorkingRoot(store, { id: 'NEW', name: 'new' }, { syncedCount: 1, confirm, cleanup })).toBe(false);
    expect(cleanup).not.toHaveBeenCalled(); expect(store.rootId()).toBe('root');
  });

  it('keeps the old root if cleanup refuses dirty content', async () => {
    const store = new WorkingRootStore(ad().a); await store.load(); await store.set('OLD', 'old');
    await expect(changeWorkingRoot(store, null, { syncedCount: 1, confirm: async () => true,
      cleanup: async () => { throw new Error('dirty local content'); } })).rejects.toThrow('dirty local content');
    expect(store.rootId()).toBe('OLD');
  });
});
