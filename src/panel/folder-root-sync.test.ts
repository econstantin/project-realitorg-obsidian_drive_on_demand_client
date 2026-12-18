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
async function fixture(mobile = false) {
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
  const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state, { notesOnlyAutomaticDownloads: mobile });
  const create = new CreateManager({ vault, index, state, drive, rootId: () => root!.id, autoUpload: () => Boolean(root) });
  const sync = new FolderRootSync({ root: () => root, drive, engine, create, vault });
  return { sync, engine, index, state, content, folders, subtree, uploads, setPlan: (nodes: DriveNode[]) => { plan = nodes; }, setRoot: (next: WorkingRoot | null) => { root = next; } };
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


describe('mobile automatic downloads', () => {
  it('downloads notes at every depth while leaving attachments on Drive across repeated scans', async () => {
    const f = await fixture(true);
    f.setPlan([node('note.MD'), node('board.canvas'), node('view.base'), node('movie.mp4'),
      node('docs', true), node('docs/deep', true), node('docs/deep/note.md'),
      node('docs/deep/manual.pdf'), node('docs/data.txt')]);
    await f.sync.sync();
    await f.sync.sync();
    expect([...f.content.keys()].sort()).toEqual(['board.canvas', 'docs/deep/note.md', 'note.MD', 'view.base']);
    expect(f.state.folderState('docs')).toBe('partial');
    expect(f.state.isUnderFullFolder('docs/deep')).toBe(false);
    expect(f.index.has('movie.mp4')).toBe(false);
    expect(f.index.has('docs/deep/manual.pdf')).toBe(false);
  });

  it('allows a manual attachment download and does not redownload it after freeing space, including after restart', async () => {
    const f = await fixture(true);
    const attachment = node('docs/data.txt');
    f.setPlan([node('docs', true), node('docs/note.md'), attachment]);
    await f.sync.sync();
    expect(f.content.has(attachment.path)).toBe(false);
    await f.engine.syncFile({ ...attachment, meta: attachment });
    await f.sync.sync();
    expect(f.content.get(attachment.path)).toBe('remote');
    await f.engine.unsyncFile(attachment.path);
    await f.state.load();
    await f.sync.sync();
    expect(f.content.has(attachment.path)).toBe(false);
    expect(f.content.get('docs/note.md')).toBe('remote');
  });

  it('allows explicitly downloading a whole folder but keeps new attachments on demand', async () => {
    const f = await fixture(true);
    const folder = node('docs', true);
    const attachment = node('docs/data.txt');
    await f.engine.applyFolderSync({ ...folder, meta: folder }, [attachment]);
    expect(f.state.folderState('docs')).toBe('checked');
    f.setPlan([folder, attachment, node('docs/new.txt'), node('docs/new.md')]);
    await f.sync.sync();
    expect(f.content.get(attachment.path)).toBe('remote');
    expect(f.content.has('docs/new.txt')).toBe(false);
    expect(f.content.get('docs/new.md')).toBe('remote');
    expect(f.state.folderState('docs')).toBe('partial');
  });

  it('automatically creates small Google link notes without downloading their content', async () => {
    const f = await fixture(true);
    f.setPlan([{ ...node('Google document'), mimeType: 'application/vnd.google-apps.document' }]);
    await f.sync.sync();
    expect(f.content.get('Google document.md')).toContain('https://docs.google.com/document/');
    expect(f.state.isSynced('Google document.md')).toBe(true);
    expect(await f.engine.freeAttachments()).toBe(0);
  });

  it('continues uploading local attachments and notes on mobile', async () => {
    const f = await fixture(true);
    f.content.set('local.txt', 'attachment');
    f.content.set('local.md', 'note');
    await f.sync.sync();
    expect(f.uploads.mock.calls.map(call => call[1])).toEqual(['local.txt', 'local.md']);
  });

  it('keeps automatic attachment downloads on desktop', async () => {
    const f = await fixture(false);
    f.setPlan([node('data.txt'), node('docs', true), node('docs/data.txt')]);
    await f.sync.sync();
    expect(f.content.get('data.txt')).toBe('remote');
    expect(f.content.get('docs/data.txt')).toBe('remote');
    expect(f.state.folderState('docs')).toBe('checked');
  });
});
