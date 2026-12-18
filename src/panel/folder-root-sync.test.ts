import { describe, it, expect, vi } from 'vitest';
import { FolderRootSync } from './folder-root-sync';
import { SyncEngine } from './sync-engine';
import { CreateManager } from './create-manager';
import { MirrorIndex } from '../mirror/mirror-index';
import { Hydrator } from '../mirror/hydrator';
import { SelectiveSyncState } from './selective-sync-state';
import { DriveClient, type DriveNode } from '../drive/drive-client';
import { setConfigDir, type VaultOps } from '../mirror/tree-mirror';
import type { PersistAdapter } from '../auth/token-store';
import type { WorkingRoot } from './working-root';

function adapter(): PersistAdapter { let data: Record<string, unknown> = {}; return { load: async () => data, save: async d => { data = d; } }; }
const node = (path: string, isFolder = false): DriveNode => ({ id: `id:${path}`, name: path.split('/').pop()!, path, isFolder, mimeType: isFolder ? 'application/vnd.google-apps.folder' : 'text/plain', modifiedTime: 't', headRevisionId: 'r' });
async function fixture() {
  setConfigDir('.obsidian');
  let root: WorkingRoot | null = { id: 'ROOT', name: 'chosen' };
  const content = new Map<string, string>(); const folders = new Set<string>(); let plan: DriveNode[] = [];
  const vault: VaultOps = {
    exists: async p => content.has(p) || folders.has(p), createFolder: async p => { folders.add(p); },
    createStub: async p => { content.set(p, ''); }, writeText: async (p, text) => { content.set(p, text); },
    readText: async p => content.get(p) ?? '', writeBinary: async () => {}, readBinary: async () => new ArrayBuffer(0),
    remove: async p => { content.delete(p); folders.delete(p); }, rename: async () => {}, isEmptyFolder: () => false,
    listChildren: parent => [...folders].map(path => ({ path, isFolder: true })).concat([...content.keys()].map(path => ({ path, isFolder: false })))
      .filter(({ path }) => path.split('/').slice(0, -1).join('/') === parent).map(({ path, isFolder }) => ({ name: path.split('/').pop()!, isFolder })),
  };
  const drive = new DriveClient(async () => { throw new Error('unexpected HTTP'); }, async () => 'fixture');
  const subtree = vi.spyOn(drive, 'subtree').mockImplementation(async () => plan);
  vi.spyOn(drive, 'readText').mockResolvedValue('remote');
  vi.spyOn(drive, 'children').mockImplementation(async id => plan.filter(n => {
    const dir = n.path.split('/').slice(0, -1).join('/'); return (dir ? `id:${dir}` : 'ROOT') === id;
  }));
  const uploads = vi.spyOn(drive, 'createFile').mockImplementation(async (parentId, name) => ({ id: `uploaded:${parentId}/${name}`, headRevisionId: 'r' }));
  vi.spyOn(drive, 'createDriveFolder').mockImplementation(async (_parentId, name) => ({ id: `uploaded:${name}` }));
  const index = new MirrorIndex(adapter()); await index.load();
  const state = new SelectiveSyncState(adapter()); await state.load();
  const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state);
  const create = new CreateManager({ vault, index, state, drive, rootId: () => root!.id, autoUpload: () => Boolean(root) });
  const sync = new FolderRootSync({ root: () => root, drive, engine, create, vault });
  return { sync, index, state, content, folders, subtree, uploads, setPlan: (nodes: DriveNode[]) => { plan = nodes; }, setRoot: (next: WorkingRoot | null) => { root = next; } };
}

describe('chosen-folder recursive discovery', () => {
  it('discovers new root files, subfolders and grandchildren on repeated passes', async () => {
    const f = await fixture(); f.setPlan([node('one.md')]); await f.sync.sync();
    f.setPlan([node('one.md'), node('new', true), node('new/deep', true), node('new/deep/two.md')]); await f.sync.sync();
    expect(f.content.get('one.md')).toBe('remote'); expect(f.content.get('new/deep/two.md')).toBe('remote');
    expect(f.index.has('')).toBe(false); expect(f.state.isSynced('new/deep/two.md')).toBe(true);
  });
  it('uploads missed local root and nested file creations, including under already indexed folders', async () => {
    const f = await fixture(); f.setPlan([node('known', true)]); await f.sync.sync();
    f.content.set('root.md', 'local'); f.content.set('known/missed.md', 'local');
    f.folders.add('brandnew'); f.folders.add('brandnew/deep'); f.content.set('brandnew/deep/new.md', 'local');
    f.content.set('.obsidian/private.md', 'private'); f.folders.add('.obsidian');
    await f.sync.sync();
    expect(f.uploads.mock.calls.map(call => call[1])).toEqual(expect.arrayContaining(['root.md', 'missed.md', 'new.md']));
    expect(f.uploads.mock.calls.some(call => call[1] === 'private.md')).toBe(false);
  });
  it('preserves collisions and continues unrelated downloads', async () => {
    const f = await fixture(); f.content.set('collision.md', 'personal'); f.setPlan([node('collision.md'), node('safe.md')]);
    await expect(f.sync.sync()).rejects.toThrow('collision.md'); expect(f.content.get('collision.md')).toBe('personal'); expect(f.content.get('safe.md')).toBe('remote');
  });
  it('does no API work until a folder is chosen', async () => {
    const f = await fixture(); f.setRoot(null); await f.sync.sync(); expect(f.subtree).not.toHaveBeenCalled(); expect(f.uploads).not.toHaveBeenCalled();
  });
  it('serializes concurrent discovery and lets a root transition await all queued work', async () => {
    const f = await fixture(); let release!: () => void; let started!: () => void;
    const begun = new Promise<void>(resolve => { started = resolve; });
    f.subtree.mockImplementationOnce(async () => { started(); await new Promise<void>(resolve => { release = resolve; }); return []; });
    const first = f.sync.sync(); const second = f.sync.sync(); await begun;
    let idle = false; const drained = f.sync.whenIdle().then(() => { idle = true; });
    await Promise.resolve(); expect(idle).toBe(false); expect(f.subtree).toHaveBeenCalledTimes(1);
    release(); await Promise.all([first, second, drained]);
    expect(idle).toBe(true); expect(f.subtree).toHaveBeenCalledTimes(2);
  });
  it('refuses a late plan after the chosen root changes', async () => {
    const f = await fixture(); f.subtree.mockImplementation(async () => { f.setRoot({ id: 'OTHER', name: 'other' }); return [node('late.md')]; });
    await expect(f.sync.sync()).rejects.toThrow('Cancelled'); expect(f.content.size).toBe(0); expect(f.uploads).not.toHaveBeenCalled();
  });
});

describe('concurrent creation discovery', () => {
  it.each([false, true])('preserves both same-path Drive IDs and local content (folder=%s)', async isFolder => {
    const f = await fixture(); f.content.set('note.md', 'local');
    const first = node(isFolder ? 'dir' : 'note.md', isFolder);
    f.setPlan([first, { ...first, id: 'OTHER' }, ...(isFolder ? [node('dir/child.md')] : [])]);
    await expect(f.sync.sync()).rejects.toThrow('Ambiguous Drive path');
    expect(f.content.get('note.md')).toBe('local'); expect(f.index.paths()).toEqual([]);
    expect(f.uploads).not.toHaveBeenCalled();
  });
});
