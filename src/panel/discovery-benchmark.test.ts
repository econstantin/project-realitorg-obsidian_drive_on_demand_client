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
import { RemoteChangeSync } from './remote-change-sync';
import { PullManager } from './pull-manager';
import { IncrementalRootScan } from './incremental-root-scan';
import { ActivityStore } from './activity';
import type { WorkingRoot } from './working-root';
import { errorText } from '../util/error-text';

const FOLDER = 'application/vnd.google-apps.folder';
const item = (id: string, name: string, parent = 'ROOT', folder = false): DriveMeta => ({ id, name, parents: [parent], mimeType: folder ? FOLDER : 'text/markdown', modifiedTime: 't', headRevisionId: 'r', size: '15' });
const metrics = { saves: 0, bytes: 0 };
const adapter = () => { let data = {}; return { load: async () => data, save: async (next: object) => { data = structuredClone(next); metrics.saves++; metrics.bytes += JSON.stringify(next).length; } }; };

async function fixture(items: DriveMeta[]) {
  setConfigDir('.obsidian');
  let root: WorkingRoot = { id: 'ROOT', name: 'LifeOS' };
  const files = new Map<string, string>(); const folders = new Set<string>();
  const requests: HttpRequest[] = [];
  let beforeRequest: (request: HttpRequest) => Promise<void> = async () => {};
  let pageSize = 1000;
  let changes: DriveMeta[] = [];
  const remoteText = new Map<string, string>();
  const metas = new Map([item('ROOT', 'LifeOS', 'OUTSIDE', true), ...items].map(n => [n.id, n]));
  const http = vi.fn(async (request: HttpRequest) => {
    requests.push(request); await new Promise(resolve => setTimeout(resolve, Number(process.env.SYNC_BENCHMARK_LATENCY_MS ?? 1))); await beforeRequest(request);
    const url = new URL(request.url); let body: unknown;
    if (url.pathname.endsWith('/changes/startPageToken')) body = { startPageToken: 'start' };
    else if (url.pathname.endsWith('/changes')) { body = { changes: changes.map(file => ({ fileId: file.id, file })), newStartPageToken: 'next' }; changes = []; }
    else if (url.pathname.endsWith('/files')) {
      const parent = /^'([^']+)' in parents/.exec(url.searchParams.get('q') ?? '')?.[1];
      const children = items.filter(n => n.parents?.includes(parent ?? ''));
      const offset = Number(url.searchParams.get('pageToken') ?? 0);
      body = { files: children.slice(offset, offset + pageSize), ...(offset + pageSize < children.length ? { nextPageToken: String(offset + pageSize) } : {}) };
    } else if (url.searchParams.get('alt') === 'media') body = remoteText.get(url.pathname.split('/').pop() ?? '') ?? 'downloaded note';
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
    listChildren: parent => [...folders].map(path => ({ path, isFolder: true }))
      .concat([...files.keys()].map(path => ({ path, isFolder: false })))
      .filter(({ path }) => path.split('/').slice(0, -1).join('/') === parent)
      .map(({ path, isFolder }) => ({ name: path.split('/').pop()!, isFolder })),
  };
  const index = new MirrorIndex(adapter()); await index.load();
  const state = new SelectiveSyncState(adapter()); await state.load();
  const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state, { notesOnlyAutomaticDownloads: true });
  const pull = new PullManager({ vault, drive, index, state });
  const create = new CreateManager({ index, state, drive, vault, rootId: () => root.id, autoUpload: () => true });
  const activity = new ActivityStore(); let job: ReturnType<ActivityStore['start']>;
  const progress: DiscoveryProgress[] = [];
  const sync = new FolderRootSync({ root: () => root, drive, engine, create, vault,
    onStart: cancel => { job = activity.start('Discovery', () => cancel.cancel()); },
    onProgress: update => { progress.push(update); job.progress(update.filesProcessed, 0, update.current, `${update.foldersListed}/${update.foldersFound} folders`); },
    onFinish: error => { if (error) job.fail(errorText(error)); else job.finish('Done'); },
  });
  const remote = new RemoteChangeSync({ drive, index, state, rootId: () => root.id, adapter: adapter(),
    vault: { rename: async () => {}, trashToVault: async () => {} }, pull });
  await remote.load();
  const scanner = new IncrementalRootScan({ root: () => root, changes: () => remote.scan(),
    discover: () => sync.sync(), sweepLocal: valid => sync.sweepLocal(valid) });
  return { sync, remote, scanner, files, folders, requests, metas, progress, activity, state, index,
    changes: (entries: DriveMeta[]) => { changes = entries; },
    setRemoteText: (id: string, content: string) => { remoteText.set(id, content); },
    before: (callback: typeof beforeRequest) => { beforeRequest = callback; },
    paginate: (size: number) => { pageSize = size; },
    changeRoot: () => { root = { id: 'OTHER', name: 'Other' }; },
  };
}


// Opt in explicitly: this runs a large synthetic provider simulation, not a device benchmark.
describe.skipIf(!process.env.SYNC_BENCHMARK)('representative sync benchmark', () => {
  it('reports onboarding and repeat discovery costs', async () => {
    const dirs = Array.from({ length: 537 }, (_, i) => item(`D${i}`, `folder-${i}`, 'ROOT', true));
    const files = Array.from({ length: 4848 }, (_, i) => item(`N${i}`, `file-${i}.${i < 1235 ? 'md' : 'pdf'}`, `D${i % dirs.length}`));
    const items = [...dirs, ...files];
    const f = await fixture(items);
    const measure = async () => {
      const start = performance.now(), first = f.requests.length, saves = metrics.saves, bytes = metrics.bytes;
      await f.scanner.scan();
      const requests = f.requests.slice(first);
      return { ms: Math.round(performance.now() - start), requests: requests.length, listings: requests.filter(r => new URL(r.url).pathname.endsWith('/files')).length, media: requests.filter(r => new URL(r.url).searchParams.get('alt') === 'media').length, metadata: requests.filter(r => new URL(r.url).pathname.includes('/files/') && new URL(r.url).searchParams.get('alt') !== 'media').length, changes: requests.filter(r => new URL(r.url).pathname.includes('/changes')).length, saves: metrics.saves - saves, bytes: metrics.bytes - bytes };
    };
    const initial = await measure(); const repeat = await measure();
    const external = item('EXTERNAL', 'external.md', 'UNRELATED');
    f.metas.set('UNRELATED', item('UNRELATED', 'unrelated', 'DRIVEROOT', true));
    f.metas.set('DRIVEROOT', { ...item('DRIVEROOT', 'My Drive', 'ROOT', true), parents: [] });
    f.metas.set(external.id, external); f.changes([external]);
    const unrelated = await measure();
    files[0].headRevisionId = 'r2';
    f.setRemoteText(files[0].id, 'edited note');
    f.changes([files[0]]);
    const trackedEdit = await measure();
    const added = [item('NEWF', 'new-folder', 'D0', true), item('NEWN', 'new.md', 'NEWF')];
    items.push(...added); f.changes(added);
    for (const entry of added) f.metas.set(entry.id, entry);
    const incremental = await measure();
    console.log(JSON.stringify({ initial, repeat, unrelated, trackedEdit, incremental, downloaded: f.files.size }));
    expect(trackedEdit.listings).toBe(0);
    expect(trackedEdit.media).toBe(1);
    expect(f.files.get('folder-0/file-0.md')).toBe('edited note');
    expect(f.files.size).toBe(1236);
    for (let i = 0; i < 1235; i++) {
      const path = `folder-${i % dirs.length}/file-${i}.md`;
      expect(f.files.get(path)).toBe(i === 0 ? 'edited note' : 'downloaded note');
      expect(f.state.isSynced(path)).toBe(true);
      expect(f.index.get(path)).toMatchObject({ driveId: `N${i}`, hydrated: true });
      expect(typeof f.index.get(path)?.syncedHash).toBe('string');
    }
    expect(f.files.get('folder-0/new-folder/new.md')).toBe('downloaded note');
  }, 300000);

  it('reports a note-heavy folder', async () => {
    const items = [item('DIR', 'notes', 'ROOT', true), ...Array.from({ length: 150 }, (_, i) => item(`N${i}`, `note-${i}.md`, 'DIR'))];
    const f = await fixture(items);
    const start = performance.now(), saves = metrics.saves, bytes = metrics.bytes;
    await f.scanner.scan();
    console.log(JSON.stringify({ noteHeavy: { ms: Math.round(performance.now() - start), requests: f.requests.length, saves: metrics.saves - saves, bytes: metrics.bytes - bytes, downloaded: f.files.size } }));
    for (let i = 0; i < 150; i++) {
      expect(f.files.get(`notes/note-${i}.md`)).toBe('downloaded note');
      expect(f.state.isSynced(`notes/note-${i}.md`)).toBe(true);
    }
  }, 120000);
});
