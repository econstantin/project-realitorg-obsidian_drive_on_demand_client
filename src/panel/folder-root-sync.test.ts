import { describe, it, expect, vi } from 'vitest';
import { FolderRootSync } from './folder-root-sync';
import { IncrementalRootScan } from './incremental-root-scan';
import { SyncEngine } from './sync-engine';
import { CreateManager } from './create-manager';
import { MirrorIndex } from '../mirror/mirror-index';
import { Hydrator } from '../mirror/hydrator';
import { SelectiveSyncState } from './selective-sync-state';
import { DriveClient, type DriveNode } from '../drive/drive-client';
import { setConfigDir, type VaultOps } from '../mirror/tree-mirror';
import type { PersistAdapter } from '../auth/token-store';
import type { WorkingRoot } from './working-root';
import { CancelToken } from '../util/cancel-token';

function adapter(): PersistAdapter { let data: Record<string, unknown> = {}; return { load: async () => data, save: async d => { data = d; } }; }
const node = (path: string, isFolder = false): DriveNode => ({ id: `id:${path}`, name: path.split('/').pop()!, path, isFolder, mimeType: isFolder ? 'application/vnd.google-apps.folder' : 'text/plain', modifiedTime: 't', headRevisionId: 'r', size: '6' });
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
  const readText = vi.spyOn(drive, 'readText').mockResolvedValue('remote');
  const children = vi.spyOn(drive, 'children').mockImplementation(async id => plan.filter(n => {
    const dir = n.path.split('/').slice(0, -1).join('/'); return (dir ? `id:${dir}` : 'ROOT') === id;
  }));
  const uploads = vi.spyOn(drive, 'createFile').mockImplementation(async (parentId, name) => ({ id: `uploaded:${parentId}/${name}`, headRevisionId: 'r' }));
  vi.spyOn(drive, 'createDriveFolder').mockImplementation(async (_parentId, name) => ({ id: `uploaded:${name}` }));
  const index = new MirrorIndex(adapter()); await index.load();
  const state = new SelectiveSyncState(adapter()); await state.load();
  const pendingDeletes = new Set<string>();
  const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state, { notesOnlyAutomaticDownloads: mobile, isPendingDelete: id => pendingDeletes.has(id) });
  const create = new CreateManager({ vault, index, state, drive, rootId: () => root!.id, autoUpload: () => Boolean(root) });
  const onProgress = vi.fn();
  const onStart = vi.fn();
  const onFinish = vi.fn();
  const sync = new FolderRootSync({ root: () => root, drive, engine, create, vault, onProgress, onStart, onFinish });
  return { sync, engine, index, state, content, folders, children, uploads, readText, pendingDeletes, onProgress, onStart, onFinish, setPlan: (nodes: DriveNode[]) => { plan = nodes; }, setRoot: (next: WorkingRoot | null) => { root = next; } };
}

describe('chosen-folder recursive discovery', () => {
  it('reports checked and found file totals as complete folder listings arrive', async () => {
    const f = await fixture(true);
    f.setPlan([node('root.md'), node('docs', true), node('docs/note.md'), node('docs/image.png')]);
    await f.sync.sync();
    expect(f.onProgress).toHaveBeenCalledWith(expect.objectContaining({ foldersListed: 1, foldersFound: 2, filesProcessed: 0, filesFound: 1 }));
    expect(f.onProgress).toHaveBeenCalledWith(expect.objectContaining({ foldersListed: 2, foldersFound: 2, filesProcessed: 1, filesFound: 3 }));
    expect(f.onFinish).toHaveBeenCalledWith(undefined, expect.objectContaining({ foldersListed: 2, filesProcessed: 3, filesFound: 3 }));
    expect(f.content.get('docs/note.md')).toBe('remote');
    expect(f.content.has('docs/image.png')).toBe(false);
  });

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
    const f = await fixture(); f.setRoot(null); await f.sync.sync(); expect(f.children).not.toHaveBeenCalled(); expect(f.uploads).not.toHaveBeenCalled();
  });
  it('shares concurrent discovery and lets a root transition await the running pass', async () => {
    const f = await fixture(); let release!: () => void; let started!: () => void;
    const begun = new Promise<void>(resolve => { started = resolve; });
    f.children.mockImplementationOnce(async () => { started(); await new Promise<void>(resolve => { release = resolve; }); return []; });
    const first = f.sync.sync(undefined, 'startup'); const second = f.sync.sync(undefined, 'manual'); await begun;
    let idle = false; const drained = f.sync.whenIdle().then(() => { idle = true; });
    await Promise.resolve(); expect(idle).toBe(false); expect(f.children).toHaveBeenCalledTimes(1);
    release(); await Promise.all([first, second, drained]);
    expect(idle).toBe(true); expect(f.children).toHaveBeenCalledTimes(1);
    expect(f.onStart).toHaveBeenCalledWith(expect.anything(), 'startup');
    expect(f.onStart).toHaveBeenCalledTimes(1);
  });
  it('drains the cancelled old root before running a queued new-root discovery', async () => {
    const f = await fixture(); const original = f.children.getMockImplementation()!;
    let release!: () => void; let started!: () => void;
    const began = new Promise<void>(r => { started = r; });
    f.children.mockImplementationOnce(async id => { started(); await new Promise<void>(r => { release = r; }); return original(id); });
    const old = f.sync.sync().then(() => undefined, error => error as unknown); await began;
    f.setRoot({ id: 'OTHER', name: 'other' }); const next = f.sync.sync();
    let idle = false; const drained = f.sync.whenIdle().then(() => { idle = true; });
    await Promise.resolve(); expect(idle).toBe(false); release();
    expect(await old).toBeInstanceOf(Error); await Promise.all([next, drained]);
    expect(f.children.mock.calls.map(c => c[0])).toEqual(['ROOT', 'OTHER']); expect(idle).toBe(true);
    expect(f.content.size).toBe(0);
  });
  it('refuses a late listing after the chosen root changes', async () => {
    const f = await fixture(); f.children.mockImplementationOnce(async () => { f.setRoot({ id: 'OTHER', name: 'other' }); return [node('late.md')]; });
    await expect(f.sync.sync()).rejects.toThrow('Cancelled'); expect(f.content.size).toBe(0); expect(f.uploads).not.toHaveBeenCalled();
  });
});

describe('incremental discovery integration', () => {
  it('avoids remote listings on a clean poll and discovers new files after a change', async () => {
    const f = await fixture(true); const root = { id: 'ROOT' };
    const changes = vi.fn().mockResolvedValue(false);
    const scanner = new IncrementalRootScan({ root: () => root, changes, discover: () => f.sync.sync(), sweepLocal: valid => f.sync.sweepLocal(valid) });
    f.setPlan([node('notes', true), node('notes/first.md')]);
    await scanner.scan(); f.children.mockClear();
    await scanner.scan(); expect(f.children).not.toHaveBeenCalled();
    f.setPlan([node('notes', true), node('notes/first.md'), node('notes/new', true), node('notes/new/new.md')]);
    changes.mockResolvedValueOnce(true);
    await scanner.scan();
    expect(f.content.get('notes/new/new.md')).toBe('remote');
    expect(f.state.isSynced('notes/new/new.md')).toBe(true);
  });
});

describe('local-only reconciliation', () => {
  it('finds missed local creates without listing remote folders', async () => {
    const f = await fixture(); f.setPlan([node('known', true)]); await f.sync.sync();
    const before = f.children.mock.calls.length;
    f.content.set('known/new.md', 'local');
    await f.sync.sweepLocal();
    // Creating a previously untracked file checks its remote siblings before upload.
    expect(f.uploads).toHaveBeenCalledWith(expect.anything(), 'new.md', expect.anything());
    expect(f.children.mock.calls.slice(before).every(([id]) => id === 'id:known')).toBe(true);
  });

  it('does not upload if inventory validity is revoked before the queued sweep', async () => {
    const f = await fixture(); let release!: () => void; let started!: () => void;
    const began = new Promise<void>(r => { started = r; });
    f.children.mockImplementationOnce(async () => { started(); await new Promise<void>(r => { release = r; }); return []; });
    const full = f.sync.sync(); await began;
    let valid = true; f.content.set('local.md', 'local');
    const sweep = f.sync.sweepLocal(() => valid).then(() => undefined, error => error as unknown);
    valid = false; release(); await full;
    const before = f.uploads.mock.calls.length;
    expect(await sweep).toBeInstanceOf(Error);
    expect(f.uploads).toHaveBeenCalledTimes(before);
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


describe('incremental discovery', () => {
  it('downloads root and nested notes before an unrelated slow subtree finishes listing', async () => {
    const f = await fixture(true);
    f.setPlan([node('root.md'), node('notes', true), node('notes/ready.md'), node('slow', true)]);
    let release!: () => void; let started!: () => void;
    const begun = new Promise<void>(resolve => { started = resolve; });
    const original = f.children.getMockImplementation()!;
    f.children.mockImplementation(async id => {
      if (id === 'id:slow') { started(); await new Promise<void>(resolve => { release = resolve; }); }
      return original(id);
    });
    const running = f.sync.sync();
    // Bound the gate so the assertion also fails cleanly against the old scanner.
    await Promise.race([begun, running]);
    try {
      expect(f.content.get('root.md')).toBe('remote');
      expect(f.content.get('notes/ready.md')).toBe('remote');
      expect(f.onProgress).toHaveBeenCalledWith(expect.objectContaining({ foldersListed: 2, filesProcessed: 2, phase: 'listing', current: 'slow' }));
    } finally { release?.(); await running; }
  });

  it('preserves completed notes on cancellation and retries unfinished discovery', async () => {
    const f = await fixture(true); const cancel = new CancelToken();
    f.setPlan([node('ready.md'), node('later', true), node('later/late.md')]);
    const original = f.children.getMockImplementation()!;
    f.children.mockImplementation(async id => { if (id === 'id:later') cancel.cancel(); return original(id); });
    await expect(f.sync.sync(cancel)).rejects.toThrow('Cancelled');
    expect(f.content.get('ready.md')).toBe('remote'); expect(f.content.has('later/late.md')).toBe(false);
    expect(f.state.isSynced('ready.md')).toBe(true);
    f.children.mockImplementation(original); await f.sync.sync();
    expect(f.content.get('later/late.md')).toBe('remote');
  });

  it('preserves ambiguous siblings while continuing another validated folder', async () => {
    const f = await fixture(true);
    f.setPlan([node('bad', true), node('bad/note.md'), { ...node('bad/note.md'), id: 'OTHER' }, node('good', true), node('good/safe.md')]);
    await expect(f.sync.sync()).rejects.toThrow('Ambiguous Drive path');
    expect(f.content.has('bad/note.md')).toBe(false); expect(f.index.has('bad/note.md')).toBe(false);
    expect(f.content.get('good/safe.md')).toBe('remote');
    expect(f.uploads).not.toHaveBeenCalled();
  });

  it('rejects a name with path separators before it can alias a later discovered file', async () => {
    const f = await fixture(true);
    f.setPlan([{ ...node('root.md'), name: 'dir/note.md' }, node('dir', true), node('dir/note.md')]);
    await expect(f.sync.sync()).rejects.toThrow('Unsafe Drive name'); expect(f.content.size).toBe(0);
  });

  it('does not recurse into excluded configuration folders', async () => {
    const f = await fixture(true);
    f.setPlan([node('.obsidian', true), node('.obsidian/plugins', true), node('safe.md')]);
    await f.sync.sync();
    expect(f.children.mock.calls.map(c => c[0])).toEqual(['ROOT']); expect(f.content.get('safe.md')).toBe('remote');
  });
});


describe('incremental discovery safety', () => {
  it('rejects an ID reused at two sibling paths before creating either projection', async () => {
    const f = await fixture(); f.setPlan([node('one.md'), { ...node('two.md'), id: 'id:one.md' }]);
    await expect(f.sync.sync()).rejects.toThrow('Ambiguous Drive identity');
    expect(f.content.size).toBe(0); expect(f.index.paths()).toEqual([]);
  });

  it('rejects a folder cycle before descending into it', async () => {
    const f = await fixture(); f.setPlan([{ ...node('loop', true), id: 'ROOT' }]);
    await expect(f.sync.sync()).rejects.toThrow('Ambiguous Drive identity'); expect(f.children).toHaveBeenCalledOnce();
    expect(f.folders.size).toBe(0);
  });

  it('retains an earlier file in the same directory if a later transfer is cancelled', async () => {
    const f = await fixture(true); const cancel = new CancelToken();
    f.setPlan([node('notes', true), node('notes/a.md'), node('notes/b.md')]);
    f.readText.mockImplementation(async id => { if (id === 'id:notes/b.md') cancel.cancel(); return 'remote'; });
    await expect(f.sync.sync(cancel)).rejects.toThrow('Cancelled');
    expect(f.content.get('notes/a.md')).toBe('remote'); expect(f.state.isSynced('notes/a.md')).toBe(true);
    expect(f.state.folderState('notes')).not.toBe('checked');
  });

  it('does not finalize a folder whose tracked identity changed after discovery', async () => {
    const f = await fixture(); const folder = node('notes', true);
    await f.engine.syncFolderChildrenAutomatically({ ...folder, meta: folder }, []);
    await f.index.set('notes', { driveId: 'OTHER', isFolder: true, hydrated: true, pinned: true, mimeType: folder.mimeType });
    await f.engine.completeFolderChildrenAutomatically({ ...folder, meta: folder }, []);
    expect(f.state.folderState('notes')).not.toBe('checked');
  });

  it('does not mark a parent complete when a child listing is ambiguous', async () => {
    const f = await fixture();
    f.setPlan([node('parent', true), node('parent/child', true), node('parent/child/a.md')]);
    await f.sync.sync(); expect(f.state.folderState('parent')).toBe('checked');
    f.setPlan([node('parent', true), node('parent/child', true), node('parent/child/a.md'), { ...node('parent/child/a.md'), id: 'OTHER' }]);
    await expect(f.sync.sync()).rejects.toThrow('Ambiguous Drive path');
    expect(f.state.folderState('parent')).not.toBe('checked'); expect(f.content.get('parent/child/a.md')).toBe('remote');
  });

  it('does not resurrect a pending-deleted folder or its descendants', async () => {
    const f = await fixture(true); f.pendingDeletes.add('id:deleted');
    f.setPlan([node('deleted', true), node('deleted/sub', true), node('deleted/sub/new.md'), node('safe.md')]);
    await expect(f.sync.sync()).rejects.toThrow('Deletion is pending');
    expect(f.content.get('safe.md')).toBe('remote'); expect(f.content.has('deleted/sub/new.md')).toBe(false);
    expect(f.children.mock.calls.map(c => c[0])).not.toContain('id:deleted/sub'); expect(f.uploads).not.toHaveBeenCalled();
  });

  it('lets a Repair cancellation stop the shared pass without starting another scan', async () => {
    const f = await fixture(); const cancel = new CancelToken(); const original = f.children.getMockImplementation()!;
    let release!: () => void; let started!: () => void;
    const began = new Promise<void>(r => { started = r; });
    f.children.mockImplementationOnce(async id => { started(); await new Promise<void>(r => { release = r; }); return original(id); });
    f.setPlan([node('late.md')]); const automatic = f.sync.sync(); await began;
    const repair = f.sync.sync(cancel); cancel.cancel(); release();
    const results = await Promise.allSettled([automatic, repair]);
    expect(results.every(r => r.status === 'rejected')).toBe(true);
    expect(f.children).toHaveBeenCalledOnce(); expect(f.content.size).toBe(0);
    expect(f.onStart).toHaveBeenCalledOnce(); expect(f.onFinish).toHaveBeenCalledOnce();
  });
});

describe('bounded content prefetch', () => {
  it('retries a failed prefetched read without replacing completed notes', async () => {
    const f = await fixture(true);
    f.setPlan([node('notes', true), ...Array.from({ length: 4 }, (_, i) => node(`notes/${i}.md`))]);
    let failed = false;
    f.readText.mockImplementation(async id => {
      if (id === 'id:notes/2.md' && !failed) { failed = true; throw new Error('temporary read failure'); }
      return 'remote';
    });
    await expect(f.sync.sync()).rejects.toThrow('notes/2.md');
    expect(f.content.get('notes/1.md')).toBe('remote');
    expect(f.content.has('notes/2.md')).toBe(false);
    expect(f.uploads).not.toHaveBeenCalled();
    await f.sync.sync();
    expect(f.content.get('notes/2.md')).toBe('remote');
    expect(f.state.isSynced('notes/2.md')).toBe(true);
    expect(f.readText.mock.calls.filter(([id]) => id === 'id:notes/1.md')).toHaveLength(1);
  });

  it('does not apply prefetched content after the working root changes', async () => {
    const f = await fixture(true);
    f.setPlan([node('notes', true), ...Array.from({ length: 5 }, (_, i) => node(`notes/${i}.md`))]);
    let release!: () => void; let started!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const parallel = new Promise<void>(r => { started = r; });
    let active = 0;
    f.readText.mockImplementation(async id => {
      if (id === 'id:notes/0.md') return 'remote';
      active++; if (active === 4) started(); await gate; return 'remote';
    });
    const first = f.sync.sync().then(() => undefined, error => error as unknown);
    await parallel;
    f.setRoot({ id: 'OTHER', name: 'other' });
    const next = f.sync.sync();
    await Promise.resolve();
    expect(f.children.mock.calls.some(([id]) => id === 'OTHER')).toBe(false);
    release(); expect(await first).toBeInstanceOf(Error); await next;
    expect(f.content.get('notes/0.md')).toBe('remote');
    expect(f.content.has('notes/1.md')).toBe(false);
  });

  it('drains reads on cancellation and leaves completed files available for retry', async () => {
    const f = await fixture(true); const cancel = new CancelToken();
    f.setPlan([node('notes', true), ...Array.from({ length: 5 }, (_, i) => node(`notes/${i}.md`))]);
    let release!: () => void; let started!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const parallel = new Promise<void>(r => { started = r; });
    let active = 0;
    f.readText.mockImplementation(async id => {
      if (id === 'id:notes/0.md') return 'remote';
      active++; if (active === 4) started(); await gate; return 'remote';
    });
    const running = f.sync.sync(cancel).then(() => undefined, error => error as unknown);
    await parallel; cancel.cancel();
    let idle = false; const drained = f.sync.whenIdle().then(() => { idle = true; });
    await Promise.resolve(); expect(idle).toBe(false);
    release(); expect(await running).toBeInstanceOf(Error); await drained;
    expect(f.content.get('notes/0.md')).toBe('remote');
    expect(f.content.has('notes/1.md')).toBe(false);
    f.readText.mockResolvedValue('remote'); await f.sync.sync();
    expect(f.content.get('notes/4.md')).toBe('remote');
    expect(f.state.isSynced('notes/4.md')).toBe(true);
  });

  it('overlaps independent downloads while preserving a local file created during a read', async () => {
    const f = await fixture(true);
    f.setPlan([node('notes', true), ...Array.from({ length: 6 }, (_, i) => node(`notes/${i}.md`))]);
    let release!: () => void; let started!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const parallel = new Promise<void>(r => { started = r; });
    let active = 0; let peak = 0;
    f.readText.mockImplementation(async id => {
      if (id === 'id:notes/0.md') return 'remote';
      active++; peak = Math.max(peak, active); if (active === 4) started();
      await gate; active--; return 'remote';
    });
    const run = f.sync.sync().then(() => undefined, error => error as unknown);
    await parallel;
    f.content.set('notes/2.md', 'local edit');
    release();
    expect(await run).toBeInstanceOf(Error);
    expect(peak).toBe(4);
    expect(f.content.get('notes/2.md')).toBe('local edit');
    expect(f.content.get('notes/5.md')).toBe('remote');
    expect(f.state.isSynced('notes/2.md')).toBe(false);
    expect(f.uploads).not.toHaveBeenCalled();
  });
});

describe('bounded listing prefetch', () => {
  it('isolates a prefetched ambiguous listing and does not upload after an incomplete inventory', async () => {
    const f = await fixture();
    const conflict = node('bad/same.md');
    f.setPlan([node('a', true), node('bad', true), node('good', true),
      conflict, { ...conflict, id: 'OTHER' }, node('good/safe.md')]);
    await expect(f.sync.sync()).rejects.toThrow('Ambiguous Drive path');
    expect(f.content.get('good/safe.md')).toBe('remote');
    expect(f.content.has('bad/same.md')).toBe(false);
    expect(f.uploads).not.toHaveBeenCalled();
  });

  it('drains admitted listings before a new root starts', async () => {
    const f = await fixture();
    f.setPlan([node('a', true), node('b', true), node('c', true), node('d', true), node('e', true)]);
    const original = f.children.getMockImplementation()!;
    let release!: () => void; let started!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const parallel = new Promise<void>(r => { started = r; });
    let active = 0; let peak = 0;
    f.children.mockImplementation(async id => {
      if (id !== 'ROOT' && id !== 'OTHER' && id !== 'id:a') {
        active++; peak = Math.max(peak, active); if (active === 3) started();
        await gate; active--;
      }
      return original(id);
    });
    const first = f.sync.sync().then(() => undefined, error => error as unknown);
    await parallel;
    f.setRoot({ id: 'OTHER', name: 'other' });
    const next = f.sync.sync();
    await Promise.resolve();
    expect(f.children.mock.calls.some(([id]) => id === 'OTHER')).toBe(false);
    release();
    expect(await first).toBeInstanceOf(Error);
    await next;
    expect(peak).toBeLessThanOrEqual(4);
    expect(f.children.mock.calls.at(-1)?.[0]).toBe('OTHER');
  });
});
