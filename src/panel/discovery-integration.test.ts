import { describe, it, expect, vi } from 'vitest';
import { DriveClient, type DriveMeta } from '../drive/drive-client';
import type { HttpRequest } from '../http';
import { MirrorIndex } from '../mirror/mirror-index';
import { Hydrator } from '../mirror/hydrator';
import { setConfigDir, type VaultOps } from '../mirror/tree-mirror';
import { SyncEngine } from './sync-engine';
import { SelectiveSyncState } from './selective-sync-state';
import { CreateManager } from './create-manager';
import { FolderRootSync, type DiscoveryProgress } from './folder-root-sync';
import { ActivityStore } from './activity';
import { CancelToken } from '../util/cancel-token';
import type { WorkingRoot } from './working-root';
import { errorText } from '../util/error-text';

const FOLDER = 'application/vnd.google-apps.folder';
const item = (id: string, name: string, parent = 'ROOT', folder = false): DriveMeta => ({ id, name, parents: [parent], mimeType: folder ? FOLDER : 'text/markdown', modifiedTime: 't', headRevisionId: 'r', size: '15' });
const adapter = () => { let data = {}; return { load: async () => data, save: async (next: object) => { data = next; } }; };
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };

async function fixture(items: DriveMeta[]) {
  setConfigDir('.obsidian');
  let root: WorkingRoot = { id: 'ROOT', name: 'LifeOS' };
  const files = new Map<string, string>(); const folders = new Set<string>();
  const requests: HttpRequest[] = [];
  let beforeRequest: (request: HttpRequest) => Promise<void> = async () => {};
  let pageSize = 1000;
  const metas = new Map([item('ROOT', 'LifeOS', 'OUTSIDE', true), ...items].map(n => [n.id, n]));
  const http = vi.fn(async (request: HttpRequest) => {
    requests.push(request); await beforeRequest(request);
    const url = new URL(request.url); let body: unknown;
    if (url.pathname.endsWith('/files')) {
      const parent = /^'([^']+)' in parents/.exec(url.searchParams.get('q') ?? '')?.[1];
      const children = items.filter(n => n.parents?.includes(parent ?? ''));
      const offset = Number(url.searchParams.get('pageToken') ?? 0);
      body = { files: children.slice(offset, offset + pageSize), ...(offset + pageSize < children.length ? { nextPageToken: String(offset + pageSize) } : {}) };
    } else if (url.searchParams.get('alt') === 'media') body = 'downloaded note';
    else body = metas.get(url.pathname.split('/').pop() ?? '');
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    return { status: body === undefined ? 404 : 200, text, json: <T>() => JSON.parse(text) as T };
  });
  const drive = new DriveClient(http, async () => 'fixture-only', 'root', { syncRoot: () => root.id, scopeIdentity: () => root });
  const vault: VaultOps = {
    exists: async p => files.has(p) || folders.has(p), createFolder: async p => { folders.add(p); },
    createStub: async p => { files.set(p, ''); }, writeText: async (p, content) => { files.set(p, content); },
    writeBinary: async () => {}, readText: async p => files.get(p) ?? '', readBinary: async () => new ArrayBuffer(0),
    remove: async p => { files.delete(p); folders.delete(p); }, rename: async () => {}, isEmptyFolder: () => false,
    listChildren: () => [],
  };
  const index = new MirrorIndex(adapter()); await index.load();
  const state = new SelectiveSyncState(adapter()); await state.load();
  const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state, { notesOnlyAutomaticDownloads: true });
  const create = new CreateManager({ index, state, drive, vault, rootId: () => root.id, autoUpload: () => true });
  const activity = new ActivityStore(); let job: ReturnType<ActivityStore['start']>;
  const progress: DiscoveryProgress[] = [];
  const sync = new FolderRootSync({ root: () => root, drive, engine, create, vault,
    onStart: cancel => { job = activity.start('Discovery', () => cancel.cancel()); },
    onProgress: update => { progress.push(update); job.progress(update.filesProcessed, 0, update.current, `${update.foldersListed}/${update.foldersFound} folders`); },
    onFinish: error => { if (error) job.fail(errorText(error)); else job.finish('Done'); },
  });
  return { sync, drive, files, folders, requests, metas, progress, activity, state, index,
    before: (callback: typeof beforeRequest) => { beforeRequest = callback; },
    paginate: (size: number) => { pageSize = size; },
    changeRoot: () => { root = { id: 'OTHER', name: 'Other' }; },
  };
}

describe('incremental discovery through the scoped Drive client', () => {
  it('downloads the first nested note after two listings in a 537-subfolder tree', async () => {
    const items = [item('NOTES', 'notes', 'ROOT', true), item('NOTE', 'ready.md', 'NOTES'),
      ...Array.from({ length: 536 }, (_, i) => item(`F${i}`, `folder-${i}`, 'ROOT', true))];
    const f = await fixture(items); const reached = deferred(); const release = deferred();
    let firstDownloadListings = 0;
    f.before(async request => {
      if (request.url.includes('alt=media') && !firstDownloadListings) firstDownloadListings = f.requests.filter(r => new URL(r.url).pathname.endsWith('/files')).length;
      if (new URL(request.url).searchParams.get('q')?.startsWith("'F0'")) { reached.resolve(); await release.promise; }
    });
    const running = f.sync.sync(); await reached.promise;
    try {
      expect(f.files.get('notes/ready.md')).toBe('downloaded note');
      expect(firstDownloadListings).toBe(2);
      expect(f.activity.running()).toMatchObject({ current: 'folder-0', progressText: '2/538 folders' });
      expect(f.progress.at(-1)).toMatchObject({ phase: 'listing', foldersListed: 2, filesProcessed: 1 });
    } finally { release.resolve(); await running; }
    expect(f.state.folderState('notes')).toBe('checked');
  });

  it.each([
    [item('A', 'same.md'), item('B', 'SAME.md')],
    [{ ...item('A', 'same'), mimeType: 'application/vnd.google-apps.document' }, item('B', 'same.md')],
    [item('A', 'cafe\u0301', 'ROOT', true), item('B', 'café', 'ROOT', true)],
  ])('validates all pagination before materializing conflicting local identities', async (...entries) => {
    const f = await fixture(entries); f.paginate(1);
    await expect(f.sync.sync()).rejects.toThrow('Ambiguous Drive path');
    expect(f.files.size).toBe(0); expect(f.folders.size).toBe(0); expect(f.index.paths()).toEqual([]);
    expect(f.requests.some(r => r.url.includes('alt=media'))).toBe(false);
  });

  it('waits for a directory’s final page before exposing even its first note', async () => {
    const f = await fixture([item('A', 'same.md'), item('B', 'SAME.md')]); f.paginate(1);
    const reached = deferred(); const release = deferred();
    f.before(async request => {
      if (new URL(request.url).searchParams.get('pageToken') === '1') { reached.resolve(); await release.promise; }
    });
    const outcome = f.sync.sync().then(() => undefined, error => error as unknown);
    await reached.promise;
    try { expect(f.files.size).toBe(0); expect(f.index.paths()).toEqual([]); }
    finally { release.resolve(); }
    expect(await outcome).toBeInstanceOf(Error);
    expect(f.files.size).toBe(0);
  });

  it('does not fetch media when a discovered item moves outside the root', async () => {
    const f = await fixture([item('NOTE', 'note.md')]);
    f.before(async request => {
      if (new URL(request.url).pathname.endsWith('/NOTE')) f.metas.get('NOTE')!.parents = ['OUTSIDE'];
    });
    await expect(f.sync.sync()).rejects.toThrow('outside the working folder');
    expect(f.files.get('note.md')).not.toBe('downloaded note');
    expect(f.requests.some(r => r.url.includes('alt=media'))).toBe(false);
  });

  it('does not fetch a prefetched note whose live ancestry moved outside the root', async () => {
    const f = await fixture([item('DIR', 'notes', 'ROOT', true), item('FIRST', 'first.md', 'DIR'), item('MOVED', 'moved.md', 'DIR')]);
    f.before(async request => {
      if (new URL(request.url).pathname.endsWith('/MOVED')) f.metas.get('MOVED')!.parents = ['OUTSIDE'];
    });
    await expect(f.sync.sync()).rejects.toThrow('moved.md');
    expect(f.files.get('notes/first.md')).toBe('downloaded note');
    expect(f.files.has('notes/moved.md')).toBe(false);
    expect(f.requests.some(r => new URL(r.url).pathname.endsWith('/MOVED') && new URL(r.url).searchParams.get('alt') === 'media')).toBe(false);
  });

  it('walks a note’s parent after its own live metadata before sending a media request', async () => {
    const f = await fixture([item('DIR', 'notes', 'ROOT', true), item('A', 'a.md', 'DIR'), item('B', 'b.md', 'DIR')]);
    const reached = deferred(); const release = deferred();
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/B') && url.searchParams.get('fields') === 'parents,mimeType,trashed') {
        reached.resolve(); await release.promise;
      }
    });
    const result = f.sync.sync().catch(error => error as unknown);
    await reached.promise;
    f.metas.get('DIR')!.parents = ['OUTSIDE'];
    release.resolve();
    expect(await result).toBeInstanceOf(Error);
    expect(f.requests.some(request => request.url.includes('/B?alt=media'))).toBe(false);
    expect(f.files.has('notes/b.md')).toBe(false);
  });

  it('starts a verified write without waiting for an unrelated final metadata response', async () => {
    const f = await fixture([item('DIR', 'notes', 'ROOT', true), item('A', 'a.md', 'DIR'), item('B', 'b.md', 'DIR')]);
    const reached = deferred(); const release = deferred();
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/B') && url.searchParams.get('fields') === 'name,parents,mimeType,trashed') {
        reached.resolve(); await release.promise;
      }
    });
    const running = f.sync.sync();
    await reached.promise;
    try {
      await vi.waitFor(() => expect(f.files.get('notes/a.md')).toBe('downloaded note'), { timeout: 500 });
    } finally {
      release.resolve(); await running;
    }
    expect(f.files.get('notes/b.md')).toBe('downloaded note');
  });

  it.each(['OUTSIDE', 'OTHER', 'RENAME', 'RETYPE'])('does not apply prefetched content after it changes to %s', async parent => {
    const f = await fixture([item('DIR', 'notes', 'ROOT', true), item('OTHER', 'other', 'ROOT', true),
      item('FIRST', 'first.md', 'DIR'), item('BLOCK', 'block.md', 'DIR'), item('MOVED', 'moved.md', 'DIR')]);
    const fetched = deferred(); const release = deferred();
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/BLOCK') && url.searchParams.get('alt') === 'media') await release.promise;
    });
    const read = f.drive.readText.bind(f.drive);
    vi.spyOn(f.drive, 'readText').mockImplementation(async (id, checks) => {
      const content = await read(id, checks);
      if (id === 'MOVED') fetched.resolve();
      return content;
    });
    const result = f.sync.sync().then(() => undefined, error => error as unknown);
    await fetched.promise;
    if (parent === 'RENAME') f.metas.get('MOVED')!.name = 'renamed.md';
    else if (parent === 'RETYPE') f.metas.get('MOVED')!.mimeType = 'application/pdf';
    else f.metas.get('MOVED')!.parents = [parent];
    release.resolve();
    expect(await result).toBeInstanceOf(Error);
    expect(f.files.get('notes/first.md')).toBe('downloaded note');
    expect(f.files.has('notes/moved.md')).toBe(false);
    expect(f.index.has('notes/moved.md')).toBe(false);
    expect(f.state.isSynced('notes/moved.md')).toBe(false);
    Object.assign(f.metas.get('MOVED')!, { parents: ['DIR'], name: 'moved.md', mimeType: 'text/markdown' });
    await f.sync.sync();
    expect(f.files.get('notes/moved.md')).toBe('downloaded note');
    expect(f.state.isSynced('notes/moved.md')).toBe(true);
  });

  it('does not apply prefetched content under a renamed ancestor', async () => {
    const f = await fixture([item('DIR', 'old', 'ROOT', true), item('FIRST', 'first.md', 'DIR'),
      item('BLOCK', 'block.md', 'DIR'), item('NOTE', 'note.md', 'DIR')]);
    const fetched = deferred(); const release = deferred();
    f.before(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/BLOCK') && url.searchParams.get('alt') === 'media') await release.promise;
    });
    const read = f.drive.readText.bind(f.drive);
    vi.spyOn(f.drive, 'readText').mockImplementation(async (id, checks) => {
      const content = await read(id, checks);
      if (id === 'NOTE') fetched.resolve();
      return content;
    });
    const result = f.sync.sync().then(() => undefined, error => error as unknown);
    await fetched.promise;
    f.metas.get('DIR')!.name = 'new';
    release.resolve();
    expect(await result).toBeInstanceOf(Error);
    expect(f.files.has('old/note.md')).toBe(false);
    expect(f.index.has('old/note.md')).toBe(false);
    f.metas.get('DIR')!.name = 'old';
    await f.sync.sync();
    expect(f.files.get('old/note.md')).toBe('downloaded note');
  });

  it.each(['OUTSIDE', 'OTHER', 'RENAME'])('does not apply a prefetched listing after its folder changes to %s', async parent => {
    const f = await fixture([item('A', 'a', 'ROOT', true), item('BLOCK', 'block', 'ROOT', true),
      item('MOVED', 'moved', 'ROOT', true), item('OTHER', 'other', 'ROOT', true)]);
    const listed = deferred(); const release = deferred();
    f.before(async request => {
      const query = new URL(request.url).searchParams.get('q') ?? '';
      if (query.startsWith("'BLOCK'")) await release.promise;
    });
    const children = f.drive.children.bind(f.drive);
    vi.spyOn(f.drive, 'children').mockImplementation(async id => {
      const nodes = await children(id);
      if (id === 'MOVED') listed.resolve();
      return nodes;
    });
    const result = f.sync.sync().then(() => undefined, error => error as unknown);
    await listed.promise;
    if (parent === 'RENAME') f.metas.get('MOVED')!.name = 'renamed';
    else f.metas.get('MOVED')!.parents = [parent];
    release.resolve();
    expect(await result).toBeInstanceOf(Error);
    expect(f.index.has('moved')).toBe(false);
    expect(f.folders.has('moved')).toBe(false);
    expect(f.state.folderState('moved')).toBe('unchecked');
    Object.assign(f.metas.get('MOVED')!, { parents: ['ROOT'], name: 'moved' });
    await f.sync.sync();
    expect(f.index.get('moved')?.driveId).toBe('MOVED');
    expect(f.folders.has('moved')).toBe(true);
  });

  it.each(['OUTSIDE', 'OTHER'])('does not index a child folder moved after its parent listing to %s', async parent => {
    const f = await fixture([item('A', 'a', 'ROOT', true), item('BLOCK', 'block', 'ROOT', true),
      item('DIR', 'dir', 'ROOT', true), item('OTHER', 'other', 'ROOT', true), item('MOVED', 'moved', 'DIR', true)]);
    const listed = deferred(); const release = deferred();
    f.before(async request => {
      const query = new URL(request.url).searchParams.get('q') ?? '';
      if (query.startsWith("'BLOCK'")) await release.promise;
    });
    const children = f.drive.children.bind(f.drive);
    vi.spyOn(f.drive, 'children').mockImplementation(async id => {
      const nodes = await children(id);
      if (id === 'DIR') listed.resolve();
      return nodes;
    });
    const result = f.sync.sync().then(() => undefined, error => error as unknown);
    await listed.promise;
    f.metas.get('MOVED')!.parents = [parent];
    release.resolve();
    expect(await result).toBeInstanceOf(Error);
    expect(f.index.has('dir/moved')).toBe(false);
    expect(f.folders.has('dir/moved')).toBe(false);
  });

  it('does not index a queued descendant after its ancestor moves within the root', async () => {
    const f = await fixture([item('DIR', 'dir', 'ROOT', true), item('OTHER', 'other', 'ROOT', true),
      item('CHILD', 'child', 'DIR', true), item('NOTE', 'note.md', 'CHILD')]);
    const children = f.drive.children.bind(f.drive);
    const listingSpy = vi.spyOn(f.drive, 'children').mockImplementation(async id => {
      const nodes = await children(id);
      if (id === 'CHILD') f.metas.get('DIR')!.parents = ['OTHER'];
      return nodes;
    });
    await expect(f.sync.sync()).rejects.toThrow();
    expect(f.folders.has('dir/child')).toBe(false);
    expect(f.index.has('dir/child')).toBe(false);
    expect(f.files.has('dir/child/note.md')).toBe(false);
    listingSpy.mockRestore();
    f.metas.get('DIR')!.parents = ['ROOT'];
    await f.sync.sync();
    expect(f.files.get('dir/child/note.md')).toBe('downloaded note');
  });

  it('rejects a delayed listing when the working-root object changes', async () => {
    const f = await fixture([item('NOTE', 'late.md')]);
    f.before(async request => { if (new URL(request.url).searchParams.get('q')) f.changeRoot(); });
    await expect(f.sync.sync()).rejects.toThrow('Cancelled');
    expect(f.files.size).toBe(0); expect(f.index.paths()).toEqual([]);
  });

  it('keeps a completed download when a later request is cancelled', async () => {
    const f = await fixture([item('NOTE', 'ready.md'), item('LATER', 'later', 'ROOT', true)]);
    const cancel = new CancelToken();
    f.before(async request => { if (new URL(request.url).searchParams.get('q')?.startsWith("'LATER'")) cancel.cancel(); });
    await expect(f.sync.sync(cancel)).rejects.toThrow('Cancelled');
    expect(f.files.get('ready.md')).toBe('downloaded note'); expect(f.state.isSynced('ready.md')).toBe(true);
  });
});
