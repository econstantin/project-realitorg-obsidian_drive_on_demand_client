// src/panel/sync-engine.test.ts
import { describe, it, expect, vi } from 'vitest';
import { SyncEngine } from './sync-engine';
import { MirrorIndex, type MirrorEntry } from '../mirror/mirror-index';
import { Hydrator } from '../mirror/hydrator';
import { SelectiveSyncState } from './selective-sync-state';
import { DriveClient } from '../drive/drive-client';
import { CancelToken } from '../util/cancel-token';
import type { VaultOps } from '../mirror/tree-mirror';
import type { PersistAdapter } from '../auth/token-store';
import type { TreeNode } from './tree-model';
import type { HttpFn, HttpResponse } from '../http';
import { setConfigDir } from '../mirror/tree-mirror';
import { hashContent } from '../util/content-hash';
import { md5 } from '../util/md5';
import { PullManager } from './pull-manager';
import { PathLocks } from '../util/path-locks';

// In Obsidian, the plugin reads this folder from Vault#configDir at load time.
setConfigDir('.obsidian');

function adapters() {
  const raw: Record<string, unknown> = {};
  const a: PersistAdapter = { async load() { return raw; }, async save(d) { Object.keys(raw).forEach((k) => delete raw[k]); Object.assign(raw, d); } };
  return a;
}
function fakeVault() {
  const files = new Set<string>();
  const folders = new Set<string>();
  const written: Record<string, string> = {};
  const binaries = new Map<string, ArrayBuffer>();
  const vault: VaultOps = {
    exists: async (p) => files.has(p) || folders.has(p),
    createFolder: async (p) => { folders.add(p); },
    createStub: async (p) => { files.add(p); },
    writeText: async (p, d) => { files.add(p); written[p] = d; },
    writeBinary: async (p, data) => { files.add(p); binaries.set(p, data); },
    readText: async (p) => written[p] ?? '',
    readBinary: async (p) => binaries.get(p) ?? new ArrayBuffer(0),
    remove: async (p) => { files.delete(p); folders.delete(p); },
    isEmptyFolder: (p) => folders.has(p) && ![...files, ...folders].some((x) => x.startsWith(p + '/')),
    rename: async () => {}, listChildren: () => [],
  };
  return { vault, files, folders, written };
}
function driveText(text: string, subtree: unknown[] = []): DriveClient {
  const http = vi.fn(async (req: { url: string }) => {
    if (req.url.includes('alt=media')) return { status: 200, text, json: <T>() => JSON.parse(text) as T };
    // Extract folder ID from the query URL to support recursive subtree queries
    const m = /%27([^%]+)%27%20in%20parents/.exec(req.url);
    const folderId = m ? m[1] : 'root';
    // Only return subtree for the root folder being queried; empty for nested folders
    const data = folderId === 'dir-id' ? subtree : [];
    return { status: 200, text: JSON.stringify({ files: data }), json: <T>() => JSON.parse(JSON.stringify({ files: data })) as T };
  }) as unknown as HttpFn;
  return new DriveClient(http, async () => 'AT');
}
const node = (path: string, isFolder = false, id = `id:${path}`): TreeNode => ({
  id, name: path.split('/').pop()!, path, isFolder,
  meta: { id, name: path.split('/').pop()!, mimeType: isFolder ? 'application/vnd.google-apps.folder' : 'text/markdown', modifiedTime: 't', headRevisionId: 'r' },
});

describe('SyncEngine local-file ownership', () => {
  it.each(['text', 'binary', 'native'])('refuses to adopt an unrelated existing %s file', async (kind) => {
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const n = node(kind === 'binary' ? 'personal.png' : 'personal.md');
    if (kind === 'binary') n.meta!.mimeType = 'image/png';
    if (kind === 'native') n.meta!.mimeType = 'application/vnd.google-apps.document';
    const localPath = kind === 'native' ? `${n.path}.md` : n.path;
    files.add(localPath);
    const writeText = vi.spyOn(vault, 'writeText');
    const writeBinary = vi.spyOn(vault, 'writeBinary');
    const drive = driveText('remote');
    const eng = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state);
    await expect(eng.syncFile(n)).rejects.toThrow('already exists locally');
    expect(state.isSynced(localPath)).toBe(false);
    expect(index.has(localPath)).toBe(false);
    expect(files.has(localPath)).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
    expect(writeBinary).not.toHaveBeenCalled();
  });

  it('keeps a native link intent through concurrent materialization of the same path', async () => {
    const { vault, written } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('remote contents');
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state);
    const native = node('doc', false, 'DOC');
    native.meta!.mimeType = 'application/vnd.google-apps.document';
    let started!: () => void;
    let release!: () => void;
    const creating = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const write = vault.writeText.bind(vault);
    vi.spyOn(vault, 'writeText').mockImplementationOnce(async (path, text) => {
      started();
      await gate;
      await write(path, text);
    });
    const nativeSync = engine.syncFile(native);
    await creating;

    let checked!: () => void;
    const regularChecked = new Promise<void>(resolve => { checked = resolve; });
    vi.spyOn(drive, 'verifySyncTarget').mockImplementationOnce(async () => { checked(); });
    const regularSync = expect(engine.syncFile(node('doc.md', false, 'MARKDOWN'))).rejects.toThrow('already exists locally');
    await regularChecked;
    release();
    await Promise.all([nativeSync, regularSync]);
    expect(index.get('doc.md')).toMatchObject({ driveId: 'DOC', hydrated: true });
    expect(index.pendingNativeLink('doc.md')).toBeUndefined();
    expect(written['doc.md']).toContain('/DOC/edit');
    expect(state.isSynced('doc.md')).toBe(true);
  });

  it('reports a local collision during folder sync without marking the file synced', async () => {
    const { vault, files } = fakeVault(); files.add('dir/personal.md');
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('remote');
    const eng = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state);
    const n = node('dir/personal.md');
    expect(await eng.applyFolderSync(node('dir', true), [{ ...n.meta!, path: n.path, isFolder: false }]))
      .toEqual({ failed: [n.path] });
    expect(state.isSynced(n.path)).toBe(false);
    expect(state.folderState('dir')).not.toBe('checked');
    expect(files.has(n.path)).toBe(true);
  });

  it('does not replace tracking for a different Drive item at the same path', async () => {
    const { vault, files } = fakeVault(); files.add('personal.md');
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const old: MirrorEntry = { driveId: 'OLD', mimeType: 'text/plain', isFolder: false, hydrated: true, pinned: true };
    await index.set('personal.md', old);
    const drive = driveText('remote');
    const eng = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state);
    await expect(eng.syncFile(node('personal.md'))).rejects.toThrow('already exists locally');
    expect(index.get('personal.md')).toEqual(old);
    expect(state.isSynced('personal.md')).toBe(false);
  });
});

describe('SyncEngine cancellation preserves local changes', () => {
  it.each(['text', 'binary', 'pending'])('keeps %s changes made while a later file is downloading', async (kind) => {
    const { vault, files, written } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const token = new CancelToken();
    const firstPath = kind === 'binary' ? 'dir/a.png' : 'dir/a.md';
    const first = node(firstPath, false, 'A');
    if (kind === 'binary') first.meta!.mimeType = 'image/png';
    const second = node('dir/b.md', false, 'B');
    const remoteBinary = new Uint8Array([1, 2]).buffer;
    const editedBinary = new Uint8Array([7, 8]).buffer;
    let pending = false;
    const drive = driveText('remote');
    vi.spyOn(drive, 'readBinary').mockResolvedValue(remoteBinary);
    vi.spyOn(drive, 'readText').mockImplementation(async (id) => {
      if (id === 'B') {
        if (kind === 'binary') await vault.writeBinary(firstPath, editedBinary);
        else if (kind === 'text') await vault.writeText(firstPath, 'local edit');
        else pending = true;
        token.cancel();
      }
      return 'remote';
    });
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state,
      { hasPending: (p) => pending && p === firstPath });
    const plan = [first, second].map((n) => ({ ...n.meta!, path: n.path, isFolder: false }));
    const failure: unknown = await engine.applyFolderSync(node('dir', true), plan, token).catch((error: unknown) => error);
    expect(files.has(firstPath)).toBe(true);
    expect(state.isSynced(firstPath)).toBe(true);
    expect(index.get(firstPath)?.driveId).toBe('A');
    if (kind === 'binary') expect(await vault.readBinary(firstPath)).toEqual(editedBinary);
    else expect(written[firstPath]).toBe(kind === 'text' ? 'local edit' : 'remote');
    expect(files.has('dir/b.md')).toBe(false);
    expect(state.isSynced('dir/b.md')).toBe(false);
    expect(index.has('dir/b.md')).toBe(false);
    expect(state.folderState('dir')).toBe('partial');
    expect(state.isUnderFullFolder('dir')).toBe(false);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/Cancelled.*kept/);
  });
});

describe('SyncEngine active transfer safety', () => {
  it('refuses working-root cleanup while a pull is active on a selected path', async () => {
    const { vault, files, written } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    await vault.writeText('n.md', 'base');
    await index.set('n.md', { driveId: 'OLD_SHARED_ID', mimeType: 'text/plain', isFolder: false,
      hydrated: true, pinned: true, headRevisionId: 'r1', syncedHash: hashContent('base') });
    await state.setFileSynced('n.md', true);
    const locks = new PathLocks();
    let release!: (content: string) => void;
    let started!: () => void;
    const downloading = new Promise<void>((resolve) => { started = resolve; });
    const drive = driveText('base');
    vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r2' });
    vi.spyOn(drive, 'readText').mockImplementation(async () => {
      started(); return new Promise<string>((resolve) => { release = resolve; });
    });
    const pull = new PullManager({ index, state, vault, drive, locks });
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state,
      { hasPending: (p) => locks.busy(p) });
    const refreshing = pull.refreshFile('n.md'); await downloading;
    await expect(engine.unsyncAll()).rejects.toThrow('Cannot free');
    expect(files.has('n.md')).toBe(true);
    expect(written['n.md']).toBe('base');
    expect(index.get('n.md')?.driveId).toBe('OLD_SHARED_ID');
    release('remote'); await refreshing; await Promise.resolve();
    await engine.unsyncAll();
    expect(files.has('n.md')).toBe(false);
  });
});

describe('SyncEngine safe eviction', () => {
  it.each(['file', 'folder', 'all'])('refuses %s eviction before deleting any dirty or pending files', async (operation) => {
    for (const problem of ['text', 'binary', 'pending', 'untracked', 'baseline', 'native']) {
      const { vault, files } = fakeVault();
      const index = new MirrorIndex(adapters()); await index.load();
      const state = new SelectiveSyncState(adapters()); await state.load();
      const clean = 'dir/a.md';
      const target = problem === 'binary' ? 'dir/z.png' : 'dir/z.md';
      await vault.writeText(clean, 'base');
      await index.set(clean, { driveId: 'A', mimeType: 'text/plain', isFolder: false, hydrated: true, pinned: true, syncedHash: hashContent('base') });
      const mimeType = problem === 'binary' ? 'image/png' : problem === 'native' ? 'application/vnd.google-apps.document' : 'text/plain';
      const content = ['text', 'binary', 'native'].includes(problem) ? 'local edit' : 'base';
      if (problem === 'binary') await vault.writeBinary(target, new TextEncoder().encode(content).buffer);
      else await vault.writeText(target, content);
      if (problem !== 'untracked') await index.set(target, {
        driveId: 'Z', mimeType, isFolder: false, hydrated: true, pinned: true,
        syncedHash: problem === 'baseline' ? undefined : hashContent('base'),
        md5Checksum: md5(new TextEncoder().encode('base').buffer),
      });
      await state.setFolderFull('dir', [clean, target], [], true);
      const drive = driveText('base');
      const eng = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state,
        { hasPending: (p: string) => problem === 'pending' && p === target });
      const run = operation === 'file' ? eng.unsyncFile(target) : operation === 'folder' ? eng.unsyncFolder(node('dir', true)) : eng.unsyncAll();
      await expect(run, `${operation}: ${problem}`).rejects.toThrow('Cannot free');
      expect(files.has(clean), problem).toBe(true);
      expect(files.has(target), problem).toBe(true);
      expect(state.isSynced(clean), problem).toBe(true);
      expect(state.isSynced(target), problem).toBe(true);
      expect(state.folderState('dir'), problem).toBe('checked');
    }
  });

  it('rechecks later files if local edits arrive after the batch preflight', async () => {
    const { vault, files, written } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    for (const path of ['dir/a.md', 'dir/z.md']) {
      await vault.writeText(path, 'base');
      await index.set(path, { driveId: path, mimeType: 'text/plain', isFolder: false, hydrated: true, pinned: true, syncedHash: hashContent('base') });
      await state.setFileSynced(path, true);
    }
    const remove = vault.remove.bind(vault);
    vi.spyOn(vault, 'remove').mockImplementation(async (path) => {
      await remove(path);
      if (path === 'dir/a.md') await vault.writeText('dir/z.md', 'new edit');
    });
    const drive = driveText('base');
    const eng = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state);
    await expect(eng.unsyncFolder(node('dir', true))).rejects.toThrow('Cannot free');
    expect(files.has('dir/z.md')).toBe(true);
    expect(written['dir/z.md']).toBe('new edit');
    expect(state.isSynced('dir/z.md')).toBe(true);
  });

  it.each(['text', 'binary', 'native'])('allows freeing verified clean %s content', async (kind) => {
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const path = kind === 'binary' ? 'file.png' : 'file.md';
    const mimeType = kind === 'binary' ? 'image/png' : kind === 'native' ? 'application/vnd.google-apps.document' : 'text/plain';
    const content = 'verified';
    if (kind === 'binary') await vault.writeBinary(path, new TextEncoder().encode(content).buffer);
    else await vault.writeText(path, content);
    await index.set(path, { driveId: 'F', mimeType, isFolder: false, hydrated: true, pinned: true,
      syncedHash: hashContent(content), md5Checksum: md5(new TextEncoder().encode(content).buffer) });
    await state.setFileSynced(path, true);
    const drive = driveText(content);
    await new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state).unsyncFile(path);
    expect(files.has(path)).toBe(false);
    expect(state.isSynced(path)).toBe(false);
    expect(index.has(path)).toBe(false);
  });
});

describe('SyncEngine', () => {
  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ])('retries an incomplete download before marking it synced (folder=%s, binary=%s)', async (folder, binary) => {
    const { vault, written } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('remote');
    const buffer = new Uint8Array([1, 2, 3]).buffer;
    const textRead = vi.spyOn(drive, 'readText').mockRejectedValueOnce(new Error('offline')).mockResolvedValue('remote');
    const binaryRead = vi.spyOn(drive, 'readBinary').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(buffer);
    const binaryWrite = vi.spyOn(vault, 'writeBinary');
    const file = node(binary ? 'dir/file.png' : 'dir/file.md');
    if (binary) file.meta!.mimeType = 'image/png';
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state);
    const run = () => folder
      ? engine.applyFolderSync(node('dir', true), [{ ...file.meta!, path: file.path, isFolder: false }])
      : engine.syncFile(file);
    if (folder) expect(await run()).toEqual({ failed: [file.path] });
    else await expect(run()).rejects.toThrow('offline');
    expect(state.isSynced(file.path)).toBe(false);
    await run();
    expect(index.get(file.path)?.hydrated).toBe(true);
    expect(state.isSynced(file.path)).toBe(true);
    if (binary) {
      expect(binaryRead).toHaveBeenCalledTimes(2);
      expect(binaryWrite).toHaveBeenCalledWith(file.path, buffer);
    } else {
      expect(textRead).toHaveBeenCalledTimes(2);
      expect(written[file.path]).toBe('remote');
    }
  });

  it.each([false, true])('does not overwrite local edits in an incomplete stub on retry (binary=%s)', async (binary) => {
    const { vault } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('remote');
    vi.spyOn(drive, 'readText').mockRejectedValue(new Error('offline'));
    vi.spyOn(drive, 'readBinary').mockRejectedValue(new Error('offline'));
    const file = node(binary ? 'file.png' : 'file.md');
    if (binary) file.meta!.mimeType = 'image/png';
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state);
    await expect(engine.syncFile(file)).rejects.toThrow('offline');
    vi.spyOn(vault, 'readText').mockResolvedValue('local edit');
    vi.spyOn(vault, 'readBinary').mockResolvedValue(new Uint8Array([7]).buffer);
    const textWrite = vi.spyOn(vault, 'writeText');
    const binaryWrite = vi.spyOn(vault, 'writeBinary');
    await expect(engine.syncFile(file)).rejects.toThrow('local content');
    expect(textWrite).not.toHaveBeenCalled();
    expect(binaryWrite).not.toHaveBeenCalled();
    expect(state.isSynced(file.path)).toBe(false);
  });

  it('does not recreate a tombstoned folder through fresh remote descendants in an ancestor sync', async () => {
    const { vault, folders, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('remote');
    const eng = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state,
      { isPendingDelete: id => id === 'DELETED_FOLDER' });
    const nodes = [
      { ...node('root/deleted', true, 'DELETED_FOLDER').meta!, path: 'root/deleted', isFolder: true },
      { ...node('root/deleted/new', true, 'FRESH_FOLDER').meta!, path: 'root/deleted/new', isFolder: true },
      { ...node('root/deleted/new/new.md', false, 'FRESH_FILE').meta!, path: 'root/deleted/new/new.md', isFolder: false },
      { ...node('root/safe.md', false, 'SAFE').meta!, path: 'root/safe.md', isFolder: false },
    ];
    const result = await eng.applyFolderSync(node('root', true), nodes);
    expect(folders.has('root/deleted')).toBe(false);
    expect(folders.has('root/deleted/new')).toBe(false);
    expect(files.has('root/deleted/new/new.md')).toBe(false);
    expect(index.has('root/deleted/new')).toBe(false);
    expect(index.has('root/deleted/new/new.md')).toBe(false);
    expect(state.isSynced('root/deleted/new/new.md')).toBe(false);
    expect(state.folderState('root')).not.toBe('checked');
    expect(result.failed).toContain('root/deleted');
    expect(files.has('root/safe.md')).toBe(true);
  });

  it('does not recreate an item whose Drive deletion is still pending', async () => {
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('remote');
    const eng = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state,
      { isPendingDelete: () => true });
    await expect(eng.syncFile(node('deleted.md'))).rejects.toThrow('Deletion is pending');
    expect(files.has('deleted.md')).toBe(false);
    expect(state.isSynced('deleted.md')).toBe(false);
  });

  it('syncFile materializes + hydrates + marks as synchronized', async () => {
    const { vault, folders, written } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const hydrator = new Hydrator(vault, index, driveText('# c'));
    const eng = new SyncEngine(vault, index, hydrator, driveText('# c'), state);

    await eng.syncFile(node('a/b.md'));
    expect(folders.has('a')).toBe(true);
    expect(written['a/b.md']).toBe('# c');
    expect(state.fileState('a/b.md')).toBe('checked');
  });

  it('syncFile honors an already cancelled token', async () => {
    const { vault } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const hydrator = new Hydrator(vault, index, driveText('# c'));
    const eng = new SyncEngine(vault, index, hydrator, driveText('# c'), state);
    const token = new CancelToken();
    token.cancel();
    await expect(eng.syncFile(node('a/b.md'), token)).rejects.toThrow('Cancelled');
    expect(state.fileState('a/b.md')).toBe('unchecked');
  });

  it('unsyncFile removes from the vault and unmarks', async () => {
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const hydrator = new Hydrator(vault, index, driveText('x'));
    const eng = new SyncEngine(vault, index, hydrator, driveText('x'), state);
    await eng.syncFile(node('n.md'));
    await eng.unsyncFile('n.md');
    expect(files.has('n.md')).toBe(false);
    expect(state.fileState('n.md')).toBe('unchecked');
  });

  it('applyFolderSync materializes the whole subtree and marks the folder full', async () => {
    const subtree = [
      { id: 'd', name: 'sub', mimeType: 'application/vnd.google-apps.folder', modifiedTime: 't' },
      { id: 'f1', name: 'x.md', mimeType: 'text/markdown', modifiedTime: 't' },
    ];
    const { vault, written } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('# data', subtree);
    const hydrator = new Hydrator(vault, index, drive);
    const eng = new SyncEngine(vault, index, hydrator, drive, state);

    const dirNode = node('dir', true, 'dir-id');
    const plan = await eng.planFolderSync(dirNode);
    await eng.applyFolderSync(dirNode, plan);
    expect(state.folderState('dir')).toBe('checked');
    expect(state.fileState('dir/x.md')).toBe('checked');
    expect(written['dir/x.md']).toBe('# data');
  });

  it('applyFolderSync calls onFileDone after EACH file (not only at the end)', async () => {
    const subtree = [
      { id: 'f1', name: 'a.md', mimeType: 'text/markdown', modifiedTime: 't' },
      { id: 'f2', name: 'b.md', mimeType: 'text/markdown', modifiedTime: 't' },
      { id: 'f3', name: 'c.md', mimeType: 'text/markdown', modifiedTime: 't' },
    ];
    const { vault } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('# data', subtree);
    const hydrator = new Hydrator(vault, index, drive);
    const eng = new SyncEngine(vault, index, hydrator, drive, state);
    const dirNode = node('dir', true, 'dir-id');
    const plan = await eng.planFolderSync(dirNode);

    const doneOrder: string[] = [];
    // at each callback, the state MUST already reflect this file as synchronized —
    // otherwise the UI would hide the spinner before the checkbox is actually checked
    const checkedAtCallTime: boolean[] = [];
    await eng.applyFolderSync(dirNode, plan, undefined, (path) => {
      doneOrder.push(path);
      checkedAtCallTime.push(state.fileState(path) === 'checked');
    });
    expect(doneOrder).toEqual(['dir/a.md', 'dir/b.md', 'dir/c.md']);
    expect(checkedAtCallTime).toEqual([true, true, true]);
  });

  it('applyFolderSync without onFileDone works as before (optional parameter)', async () => {
    const subtree = [{ id: 'f1', name: 'x.md', mimeType: 'text/markdown', modifiedTime: 't' }];
    const { vault } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('# data', subtree);
    const hydrator = new Hydrator(vault, index, drive);
    const eng = new SyncEngine(vault, index, hydrator, drive, state);
    const dirNode = node('dir', true, 'dir-id');
    const result = await eng.applyFolderSync(dirNode, await eng.planFolderSync(dirNode));
    expect(result.failed).toEqual([]);
  });

  it('unsyncFolder removes the whole subtree and resets the state', async () => {
    const subtree = [
      { id: 'd', name: 'sub', mimeType: 'application/vnd.google-apps.folder', modifiedTime: 't' },
      { id: 'f1', name: 'x.md', mimeType: 'text/markdown', modifiedTime: 't' },
    ];
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('# data', subtree);
    const hydrator = new Hydrator(vault, index, drive);
    const eng = new SyncEngine(vault, index, hydrator, drive, state);
    const dirNode = node('dir', true, 'dir-id');
    await eng.applyFolderSync(dirNode, await eng.planFolderSync(dirNode));
    expect(state.folderState('dir')).toBe('checked');
    await eng.unsyncFolder(dirNode);
    expect(state.folderState('dir')).toBe('unchecked');
    expect(state.syncedUnder('dir')).toEqual([]);
    expect(files.has('dir/x.md')).toBe(false);
  });

  it('unsyncAll removes all synchronized files and clears state + index (working folder change)', async () => {
    const subtree = [
      { id: 'd', name: 'sub', mimeType: 'application/vnd.google-apps.folder', modifiedTime: 't' },
      { id: 'f1', name: 'x.md', mimeType: 'text/markdown', modifiedTime: 't' },
    ];
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('# data', subtree);
    const hydrator = new Hydrator(vault, index, drive);
    const eng = new SyncEngine(vault, index, hydrator, drive, state);
    await eng.applyFolderSync(node('dir', true, 'dir-id'), await eng.planFolderSync(node('dir', true, 'dir-id')));
    expect(state.allSynced().length).toBeGreaterThan(0);
    expect(index.paths().length).toBeGreaterThan(0);

    await eng.unsyncAll();

    expect(state.allSynced()).toEqual([]);
    expect(state.allFullFolders()).toEqual([]);
    expect(index.paths()).toEqual([]);
    expect(files.has('dir/x.md')).toBe(false);
  });

  it('syncFile never overwrites a pre-existing file (data-safety)', async () => {
    const { vault, files, written } = fakeVault();
    files.add('personal.md'); // user file already present
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const hydrator = new Hydrator(vault, index, driveText('DEPUIS DRIVE'));
    const eng = new SyncEngine(vault, index, hydrator, driveText('DEPUIS DRIVE'), state);
    await expect(eng.syncFile(node('personal.md'))).rejects.toThrow('already exists locally');
    expect(state.isSynced('personal.md')).toBe(false);
    expect(written['personal.md']).toBeUndefined(); // Drive content NOT written on top
  });

  it('unsyncFile prunes parent folders that became empty', async () => {
    const { vault, files, folders } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const hydrator = new Hydrator(vault, index, driveText('# c'));
    const eng = new SyncEngine(vault, index, hydrator, driveText('# c'), state);
    await eng.syncFile(node('a/b/c.md'));
    await eng.unsyncFile('a/b/c.md');
    expect(files.has('a/b/c.md')).toBe(false);
    expect(folders.has('a/b')).toBe(false);
    expect(folders.has('a')).toBe(false);
  });

  it('unsyncFile keeps a non-empty parent folder', async () => {
    const { vault, folders } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const hydrator = new Hydrator(vault, index, driveText('# c'));
    const eng = new SyncEngine(vault, index, hydrator, driveText('# c'), state);
    await eng.syncFile(node('a/b/c.md'));
    await eng.syncFile(node('a/b/d.md'));
    await eng.unsyncFile('a/b/c.md');
    expect(folders.has('a/b')).toBe(true); // d.md is still there
  });

  it('unsyncFolder never deletes an untracked user file (data-safety)', async () => {
    const { vault, files, folders } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const hydrator = new Hydrator(vault, index, driveText('# c'));
    const eng = new SyncEngine(vault, index, hydrator, driveText('# c'), state);
    await eng.syncFile(node('A/B/c.md'));
    files.add('A/user.md'); // user file never synchronized by the plugin
    await eng.unsyncFolder(node('A', true));
    expect(files.has('A/user.md')).toBe(true); // preserved
    expect(files.has('A/B/c.md')).toBe(false); // tracked file deleted
    expect(folders.has('A/B')).toBe(false); // subfolder that became empty, pruned
    expect(folders.has('A')).toBe(true); // kept because user.md stays in it
  });

  it('applyFolderSync now includes binary files (no longer excluded)', async () => {
    const subtree = [
      { id: 'f1', name: 'x.md', mimeType: 'text/markdown', modifiedTime: 't' },
      { id: 'f2', name: 'pic.png', mimeType: 'image/png', modifiedTime: 't' },
    ];
    const { vault, files, written } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('# data', subtree);
    const mockBuffer = new Uint8Array([1]).buffer;
    vi.spyOn(drive, 'readBinary').mockResolvedValue(mockBuffer);
    const hydrator = new Hydrator(vault, index, drive);
    const eng = new SyncEngine(vault, index, hydrator, drive, state);

    const writeBinarySpy = vi.spyOn(vault, 'writeBinary');
    const dirNode = node('dir', true, 'dir-id');
    const plan = await eng.planFolderSync(dirNode);
    await eng.applyFolderSync(dirNode, plan);
    expect(written['dir/x.md']).toBe('# data');
    expect(state.fileState('dir/x.md')).toBe('checked');
    // binary files (non Google-native) are now materialized too
    expect(files.has('dir/pic.png')).toBe(true);
    expect(state.fileState('dir/pic.png')).toBe('checked');
    expect(index.get('dir/pic.png')).toBeDefined();
    // check that writeBinary was called with the exact buffer
    expect(writeBinarySpy).toHaveBeenCalledWith('dir/pic.png', mockBuffer);
    // check that the mimeType is correctly stored in the index
    expect(index.get('dir/pic.png')?.mimeType).toBe('image/png');
  });

  it('applyFolderSync indexes folders with their driveId', async () => {
    const subtree = [
      { id: 'dsub', name: 'sub', mimeType: 'application/vnd.google-apps.folder', modifiedTime: 't' },
      { id: 'f1', name: 'x.md', mimeType: 'text/markdown', modifiedTime: 't' },
    ];
    const { vault } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('# data', subtree);
    const hydrator = new Hydrator(vault, index, drive);
    const eng = new SyncEngine(vault, index, hydrator, drive, state);
    const dirNode = node('dir', true, 'dir-id');
    await eng.applyFolderSync(dirNode, await eng.planFolderSync(dirNode));
    expect(index.get('dir')?.driveId).toBe('dir-id');
    expect(index.get('dir')?.isFolder).toBe(true);
    expect(index.get('dir/sub')?.driveId).toBe('dsub');
  });

  it('applyFolderSync cancelled midway: files created during this attempt are undone', async () => {
    const subtree = [
      { id: 'f1', name: 'a.md', mimeType: 'text/markdown', modifiedTime: 't' },
      { id: 'f2', name: 'b.md', mimeType: 'text/markdown', modifiedTime: 't' },
    ];
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('# data', subtree);
    const hydrator = new Hydrator(vault, index, drive);
    const eng = new SyncEngine(vault, index, hydrator, drive, state);
    const dirNode = node('dir', true, 'dir-id');
    const plan = await eng.planFolderSync(dirNode);
    const token = new CancelToken();
    // cancel as soon as the first file is indexed (just before the 2nd loop iteration)
    const originalSet = index.set.bind(index);
    vi.spyOn(index, 'set').mockImplementation(async (p: string, e: MirrorEntry) => {
      const r = await originalSet(p, e);
      if (p === 'dir/a.md') token.cancel();
      return r;
    });
    await expect(eng.applyFolderSync(dirNode, plan, token)).rejects.toThrow('Cancelled');
    // a.md was materialized DURING this attempt: cancellation = undone (rollback)
    expect(state.fileState('dir/a.md')).toBe('unchecked');
    expect(files.has('dir/a.md')).toBe(false);
    // b.md was never processed
    expect(state.fileState('dir/b.md')).toBe('unchecked');
  });

  it('cancellation: does NOT undo a file already synchronized by a previous run', async () => {
    const subtree = [
      { id: 'f1', name: 'a.md', mimeType: 'text/markdown', modifiedTime: 't' },
      { id: 'f2', name: 'b.md', mimeType: 'text/markdown', modifiedTime: 't' },
    ];
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('# data', subtree);
    const hydrator = new Hydrator(vault, index, drive);
    const eng = new SyncEngine(vault, index, hydrator, drive, state);
    const dirNode = node('dir', true, 'dir-id');
    const plan = await eng.planFolderSync(dirNode);
    // a.md is already present/synchronized from a previous attempt
    const previous = node('dir/a.md', false, 'f1');
    await eng.syncFile(previous);
    expect(state.fileState('dir/a.md')).toBe('checked');
    // 2nd attempt: cancelled right after materializing b.md (new this time)
    const token = new CancelToken();
    const originalSet = index.set.bind(index);
    vi.spyOn(index, 'set').mockImplementation(async (p: string, e: MirrorEntry) => {
      const r = await originalSet(p, e);
      if (p === 'dir/b.md') token.cancel();
      return r;
    });
    await expect(eng.applyFolderSync(dirNode, plan, token)).rejects.toThrow('Cancelled');
    // a.md (pre-existing) must stay synchronized — never touched by the rollback
    expect(state.fileState('dir/a.md')).toBe('checked');
    expect(files.has('dir/a.md')).toBe(true);  // pre-existing: never touched on disk
    // b.md (new this run) must be undone
    expect(state.fileState('dir/b.md')).toBe('unchecked');
    expect(files.has('dir/b.md')).toBe(false); // created this run: properly removed from disk
  });

  it('unsyncFolder cancelled midway: files already removed stay unmarked, the others stay synchronized', async () => {
    const subtree = [
      { id: 'f1', name: 'a.md', mimeType: 'text/markdown', modifiedTime: 't' },
      { id: 'f2', name: 'b.md', mimeType: 'text/markdown', modifiedTime: 't' },
    ];
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('# data', subtree);
    const hydrator = new Hydrator(vault, index, drive);
    const eng = new SyncEngine(vault, index, hydrator, drive, state);
    const dirNode = node('dir', true, 'dir-id');
    await eng.applyFolderSync(dirNode, await eng.planFolderSync(dirNode));
    expect(state.fileState('dir/a.md')).toBe('checked');
    expect(state.fileState('dir/b.md')).toBe('checked');

    const token = new CancelToken();
    // cancel as soon as the first file is removed from the vault
    const originalRemove = vault.remove.bind(vault);
    vi.spyOn(vault, 'remove').mockImplementation(async (p: string) => {
      await originalRemove(p);
      if (p === 'dir/a.md') token.cancel();
    });
    await expect(eng.unsyncFolder(dirNode, token)).rejects.toThrow('Cancelled');
    // a.md was physically deleted AND unmarked despite the cancellation
    expect(files.has('dir/a.md')).toBe(false);
    expect(state.fileState('dir/a.md')).toBe('unchecked');
    // b.md was never processed: still present and still marked as synchronized
    expect(files.has('dir/b.md')).toBe(true);
    expect(state.fileState('dir/b.md')).toBe('checked');
  });

  it('unsyncFolder removes a folder left empty (no synchronized file in it)', async () => {
    const { vault, folders } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const hydrator = new Hydrator(vault, index, driveText('x'));
    const eng = new SyncEngine(vault, index, hydrator, driveText('x'), state);
    // simulates a checked empty folder: created by applyFolderSync with an empty subtree
    const dirNode = node('dir-vide', true, 'dir-id');
    await eng.applyFolderSync(dirNode, []);
    expect(folders.has('dir-vide')).toBe(true);
    await eng.unsyncFolder(dirNode);
    expect(folders.has('dir-vide')).toBe(false);
    expect(state.folderState('dir-vide')).toBe('unchecked');
  });

  it('unsyncFolder keeps a folder that still contains an untracked user file', async () => {
    const { vault, files, folders } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const hydrator = new Hydrator(vault, index, driveText('x'));
    const eng = new SyncEngine(vault, index, hydrator, driveText('x'), state);
    const dirNode = node('dir', true, 'dir-id');
    await eng.syncFile(node('dir/synced.md', false, 'f1'));
    files.add('dir/personal.md'); // user file never synchronized by the plugin
    await index.set('dir', { driveId: 'DIR', mimeType: 'application/vnd.google-apps.folder', isFolder: true, hydrated: true, pinned: true });
    await eng.unsyncFolder(dirNode);
    expect(files.has('dir/synced.md')).toBe(false); // removed (was synchronized)
    expect(files.has('dir/personal.md')).toBe(true);    // preserved (never tracked)
    expect(index.paths().some((p) => p === 'dir' || p.startsWith('dir/'))).toBe(false);
    expect(folders.has('dir')).toBe(true);            // folder kept because not empty
  });

  it('applyFolderSync isolates an error on one file: the others still synchronize', async () => {
    const subtree = [
      { id: 'BAD', name: 'casse.md', mimeType: 'text/markdown', modifiedTime: 't' },
      { id: 'GOOD', name: 'ok.md', mimeType: 'text/markdown', modifiedTime: 't' },
    ];
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('# contenu', subtree);
    vi.spyOn(drive, 'readText').mockImplementation(async (id: string) => {
      if (id === 'BAD') throw new Error('boom network');
      return '# contenu';
    });
    const hydrator = new Hydrator(vault, index, drive);
    const eng = new SyncEngine(vault, index, hydrator, drive, state);
    const dirNode = node('dir', true, 'dir-id');
    const plan = await eng.planFolderSync(dirNode);
    const result = await eng.applyFolderSync(dirNode, plan);
    expect(result.failed).toEqual(['dir/casse.md']);
    expect(files.has('dir/ok.md')).toBe(true);
    expect(state.fileState('dir/ok.md')).toBe('checked');
    // the failed file is NOT marked as synchronized
    expect(state.fileState('dir/casse.md')).toBe('unchecked');
    // the folder stays partial (not "complete") since not everything succeeded
    expect(state.folderState('dir')).toBe('partial');
  });

  it('applyFolderSync on the plugin own folder is a complete no-op', async () => {
    const { vault, folders } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const hydrator = new Hydrator(vault, index, driveText('x'));
    const eng = new SyncEngine(vault, index, hydrator, driveText('x'), state);
    const selfNode = node('.obsidian/plugins/google-drive-fod', true, 'self-id');
    await eng.applyFolderSync(selfNode, []);
    expect(folders.has('.obsidian/plugins/google-drive-fod')).toBe(false);
    expect(state.folderState('.obsidian/plugins/google-drive-fod')).toBe('unchecked');
  });

  it('syncFile on a Google Doc creates a .md link note (never raw content)', async () => {
    const { vault, files, written } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const hydrator = new Hydrator(vault, index, driveText('x'));
    const eng = new SyncEngine(vault, index, hydrator, driveText('x'), state);
    const docNode = {
      ...node('Mon Rapport', false, 'doc-id'),
      meta: { id: 'doc-id', name: 'Mon Rapport', mimeType: 'application/vnd.google-apps.document', modifiedTime: 't' },
    };
    await eng.syncFile(docNode);
    // .md suffix required so that Obsidian recognizes the file as an editable note
    expect(files.has('Mon Rapport')).toBe(false);
    expect(files.has('Mon Rapport.md')).toBe(true);
    expect(state.fileState('Mon Rapport.md')).toBe('checked');
    expect(index.get('Mon Rapport.md')?.mimeType).toBe('application/vnd.google-apps.document');
    expect(index.get('Mon Rapport.md')?.hydrated).toBe(true);
    expect(written['Mon Rapport.md']).toContain('https://docs.google.com/document/d/doc-id/edit');
  });

  it('applyFolderSync includes Google Docs as .md link notes', async () => {
    const { vault, files, written } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const subtree = [{ id: 'doc-id', name: 'Meeting notes', mimeType: 'application/vnd.google-apps.document', modifiedTime: 't' }];
    const drive = driveText('# texte', subtree);
    const hydrator = new Hydrator(vault, index, drive);
    const eng = new SyncEngine(vault, index, hydrator, drive, state);
    const dirNode = node('dir', true, 'dir-id');
    const plan = await eng.planFolderSync(dirNode);
    const result = await eng.applyFolderSync(dirNode, plan);
    expect(result.failed).toEqual([]);
    expect(files.has('dir/Meeting notes')).toBe(false);
    expect(files.has('dir/Meeting notes.md')).toBe(true);
    expect(state.fileState('dir/Meeting notes.md')).toBe('checked');
    expect(written['dir/Meeting notes.md']).toContain('https://docs.google.com/document/d/doc-id/edit');
  });

  it('unsyncFile on a synchronized Google Doc removes the .md link note', async () => {
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const hydrator = new Hydrator(vault, index, driveText('x'));
    const eng = new SyncEngine(vault, index, hydrator, driveText('x'), state);
    const docNode = {
      ...node('Mon Rapport', false, 'doc-id'),
      meta: { id: 'doc-id', name: 'Mon Rapport', mimeType: 'application/vnd.google-apps.document', modifiedTime: 't' },
    };
    await eng.syncFile(docNode);
    await eng.unsyncFile('Mon Rapport.md');
    expect(files.has('Mon Rapport.md')).toBe(false);
    expect(state.fileState('Mon Rapport.md')).toBe('unchecked');
  });
});

describe('SyncEngine root-transition lifecycle', () => {
  it('verifies native-file root membership before any local content or tracking changes', async () => {
    const { vault } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('remote');
    const write = vi.spyOn(vault, 'writeText'); const create = vi.spyOn(vault, 'createFolder');
    const verifyNativeTarget = vi.fn(async () => { throw new Error('outside chosen folder'); });
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state, { verifyNativeTarget });
    const native = node('nested/doc', false, 'OUTSIDE'); native.meta!.mimeType = 'application/vnd.google-apps.document';
    await expect(engine.syncFile(native)).rejects.toThrow('outside chosen folder');
    expect(verifyNativeTarget).toHaveBeenCalledWith('OUTSIDE'); expect(write).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled();
    expect(index.paths()).toEqual([]); expect(state.allSynced()).toEqual([]);
  });

  it('drains a delayed native-link write before cleanup and rebinding the same path', async () => {
    const { vault, written } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('remote'); let changing = false;
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state, { canRun: () => !changing });
    const native = node('doc', false, 'OLD'); native.meta!.mimeType = 'application/vnd.google-apps.document';
    let began!: () => void; let release!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    const original = vault.writeText.bind(vault);
    vi.spyOn(vault, 'writeText').mockImplementationOnce(async (path, text) => { began(); await new Promise<void>(resolve => { release = resolve; }); await original(path, text); });
    const syncing = engine.syncFile(native); await started; changing = true;
    let drained = false;
    const transition = (async () => { await engine.whenIdle(); drained = true; await engine.unsyncAll(); changing = false; })();
    await Promise.resolve(); expect(drained).toBe(false); expect(index.has('doc.md')).toBe(false);
    release(); await Promise.all([syncing, transition]);
    expect(index.has('doc.md')).toBe(false);
    const replacement = node('doc', false, 'NEW'); replacement.meta!.mimeType = 'application/vnd.google-apps.document';
    await engine.syncFile(replacement);
    expect(index.get('doc.md')?.driveId).toBe('NEW'); expect(written['doc.md']).toContain('/NEW/edit');
  });

  it('blocks new manual work during a root change while allowing unsyncAll cleanup', async () => {
    const { vault } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('remote');
    const subtree = vi.spyOn(drive, 'subtree'); const create = vi.spyOn(vault, 'createFolder'); const write = vi.spyOn(vault, 'writeText'); const remove = vi.spyOn(vault, 'remove');
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state, { canRun: () => false });
    for (const attempt of [() => engine.syncFile(node('a.md')), () => engine.unsyncFile('a.md'), () => engine.planFolderSync(node('dir', true)),
      () => engine.applyFolderSync(node('dir', true), []), () => engine.unsyncFolder(node('dir', true))]) {
      await expect(attempt()).rejects.toThrow('Working folder is changing');
    }
    await engine.whenIdle(); await engine.unsyncAll();
    expect(subtree).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
    expect(index.paths()).toEqual([]);
  });
});


describe('attachment cleanup', () => {
  async function fixture(pending = false) {
    const { vault, files, written } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const drive = driveText('remote');
    const readBinary = vi.spyOn(drive, 'readBinary').mockResolvedValue(new Uint8Array([1, 2]).buffer);
    const evict = vi.fn((path: string) => vault.remove(path));
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state, {
      notesOnlyAutomaticDownloads: true, evictLocalFile: evict, hasPending: () => pending,
    });
    for (const path of ['note.md', 'board.canvas', 'view.base', 'data.txt', 'image.png']) {
      const file = node(path);
      file.meta!.mimeType = path.endsWith('.png') ? 'image/png' : 'application/octet-stream';
      if (path.endsWith('.txt')) file.meta!.mimeType = 'text/plain';
      await engine.syncFile(file);
    }
    return { vault, files, written, index, state, drive, readBinary, engine, evict };
  }

  it('evicts attachments only, preserves notes and never mutates Drive', async () => {
    const f = await fixture();
    const update = vi.spyOn(f.drive, 'updateBinary');
    expect(await f.engine.freeAttachments()).toBe(2);
    expect([...f.files].sort()).toEqual(['board.canvas', 'note.md', 'view.base']);
    expect(f.state.allSynced().sort()).toEqual(['board.canvas', 'note.md', 'view.base']);
    expect(f.index.has('image.png')).toBe(false);
    expect(f.evict.mock.calls.map(call => call[0])).toEqual(['data.txt', 'image.png']);
    expect(update).not.toHaveBeenCalled();
    await f.engine.syncFileAutomatically(node('data.txt'));
    expect(f.files.has('data.txt')).toBe(false);
  });

  it.each(['dirty text', 'dirty binary', 'pending'])('preserves the entire batch when an attachment has %s changes', async kind => {
    const f = await fixture(kind === 'pending');
    if (kind === 'dirty text') f.written['data.txt'] = 'local edit';
    if (kind === 'dirty binary') await f.vault.writeBinary('image.png', new Uint8Array([9]).buffer);
    await expect(f.engine.freeAttachments()).rejects.toThrow(/Cannot free/);
    expect(f.evict).not.toHaveBeenCalled();
    expect(f.files.has('data.txt')).toBe(true);
    expect(f.files.has('image.png')).toBe(true);
    expect(f.state.isSynced('image.png')).toBe(true);
  });

  it('continues refreshing manually downloaded binary attachments', async () => {
    const f = await fixture();
    const next = new Uint8Array([3, 4]).buffer;
    vi.spyOn(f.drive, 'getRevision').mockResolvedValue({ headRevisionId: 'new', md5Checksum: md5(next) });
    f.readBinary.mockResolvedValue(next);
    const pull = new PullManager({ vault: f.vault, index: f.index, drive: f.drive, state: f.state });
    expect(await pull.refreshFile('image.png')).toBe('pulled');
    expect(await f.vault.readBinary('image.png')).toEqual(next);
  });
});


describe('Canvas/Base baseline compatibility', () => {
  it.each(['canvas', 'base'])('keeps an existing MD5-only .%s file syncing without a false conflict', async extension => {
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const path = `existing.${extension}`;
    const original = new TextEncoder().encode('{"original":true}').buffer;
    const next = new TextEncoder().encode('{"remote":true}').buffer;
    await vault.writeBinary(path, original);
    await index.set(path, { driveId: 'existing', mimeType: 'application/octet-stream', isFolder: false,
      hydrated: true, pinned: true, md5Checksum: md5(original), headRevisionId: 'old' });
    await state.setFileSynced(path, true);
    const drive = driveText('unexpected text download');
    const binaryRead = vi.spyOn(drive, 'readBinary').mockResolvedValue(next);
    vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'new', md5Checksum: md5(next) });
    const updateText = vi.spyOn(drive, 'updateText');
    const updateBinary = vi.spyOn(drive, 'updateBinary');
    const onConflict = vi.fn();
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state);
    const file = node(path, false, 'existing'); file.meta!.mimeType = 'application/octet-stream';
    await expect(engine.syncFileAutomatically(file)).resolves.toBeUndefined();
    const pull = new PullManager({ vault, index, drive, state, onConflict });
    expect(await pull.refreshFile(path)).toBe('pulled');
    expect(await vault.readBinary(path)).toEqual(next);
    expect(binaryRead).toHaveBeenCalledTimes(1);
    expect(onConflict).not.toHaveBeenCalled();
    expect(updateText).not.toHaveBeenCalled();
    expect(updateBinary).not.toHaveBeenCalled();
    expect([...files]).toEqual([path]);
    expect(index.get(path)?.md5Checksum).toBe(md5(next));
  });
});

describe('edits during the final eviction check', () => {
  it.each(['file', 'bulk', 'folder', 'all'])('preserves text and binary edits during %s cleanup', async operation => {
    for (const binary of [false, true]) {
      const { vault, files } = fakeVault();
      const index = new MirrorIndex(adapters()); await index.load();
      const state = new SelectiveSyncState(adapters()); await state.load();
      const path = binary ? 'dir/image.png' : 'dir/data.txt';
      const base = new TextEncoder().encode('base').buffer;
      const edit = new TextEncoder().encode('unsynced edit').buffer;
      if (binary) await vault.writeBinary(path, base); else await vault.writeText(path, 'base');
      await index.set(path, { driveId: 'file', mimeType: binary ? 'image/png' : 'text/plain', isFolder: false,
        hydrated: true, pinned: true, syncedHash: hashContent('base'), md5Checksum: md5(base) });
      await state.setFileSynced(path, true);
      let pending = false; let reads = 0;
      const change = () => { if (++reads === (operation === 'file' ? 1 : 2)) pending = true; return pending; };
      if (binary) {
        const read = vault.readBinary.bind(vault);
        vi.spyOn(vault, 'readBinary').mockImplementation(async p => {
          const snapshot = await read(p);
          if (change()) await vault.writeBinary(p, edit);
          return snapshot;
        });
      } else {
        const read = vault.readText.bind(vault);
        vi.spyOn(vault, 'readText').mockImplementation(async p => {
          const snapshot = await read(p);
          if (change()) await vault.writeText(p, 'unsynced edit');
          return snapshot;
        });
      }
      const evict = vi.fn((p: string) => vault.remove(p));
      const drive = driveText('base');
      const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state,
        { hasPending: () => pending, evictLocalFile: evict });
      const result = operation === 'file' ? engine.unsyncFile(path) : operation === 'bulk' ? engine.freeAttachments()
        : operation === 'folder' ? engine.unsyncFolder(node('dir', true)) : engine.unsyncAll();
      await expect(result).rejects.toThrow('Cannot free');
      expect(evict).not.toHaveBeenCalled();
      expect(files.has(path)).toBe(true);
      expect(state.isSynced(path)).toBe(true);
      expect(index.has(path)).toBe(true);
    }
  });

  it.each(['replace', 'mutate'])('refuses eviction if a baseline changes during its read (%s)', async kind => {
    const { vault, files } = fakeVault();
    const index = new MirrorIndex(adapters()); await index.load();
    const state = new SelectiveSyncState(adapters()); await state.load();
    const path = 'data.txt';
    await vault.writeText(path, 'base');
    const entry: MirrorEntry = { driveId: 'old', mimeType: 'text/plain', isFolder: false, hydrated: true,
      pinned: true, syncedHash: hashContent('base') };
    await index.set(path, entry); await state.setFileSynced(path, true);
    vi.spyOn(vault, 'readText').mockImplementation(async () => {
      if (kind === 'replace') await index.set(path, { ...entry, driveId: 'new' });
      else await index.setRevision(path, 'new-revision');
      return 'base';
    });
    const evict = vi.fn((p: string) => vault.remove(p));
    const drive = driveText('base');
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state, { evictLocalFile: evict });
    await expect(engine.unsyncFile(path)).rejects.toThrow('Cannot free');
    expect(evict).not.toHaveBeenCalled();
    expect(files.has(path)).toBe(true);
    expect(state.isSynced(path)).toBe(true);
  });
});


it('rechecks pending edits between the completed content check and eviction', async () => {
  const { vault, files, written } = fakeVault();
  const index = new MirrorIndex(adapters()); await index.load();
  const state = new SelectiveSyncState(adapters()); await state.load();
  const path = 'data.txt';
  await vault.writeText(path, 'base');
  await index.set(path, { driveId: 'file', mimeType: 'text/plain', isFolder: false, hydrated: true,
    pinned: true, syncedHash: hashContent('base') });
  await state.setFileSynced(path, true);
  let pending = false;
  vi.spyOn(vault, 'readText').mockImplementation(async () => {
    // Schedule an edit after the safety check resumes but before its caller resumes.
    queueMicrotask(() => queueMicrotask(() => { pending = true; written[path] = 'new edit'; }));
    return 'base';
  });
  const evict = vi.fn((p: string) => vault.remove(p));
  const drive = driveText('base');
  const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state,
    { hasPending: () => pending, evictLocalFile: evict });
  await expect(engine.unsyncFile(path)).rejects.toThrow('Cannot free');
  expect(evict).not.toHaveBeenCalled();
  expect(files.has(path)).toBe(true);
  expect(written[path]).toBe('new edit');
  expect(state.isSynced(path)).toBe(true);
});
