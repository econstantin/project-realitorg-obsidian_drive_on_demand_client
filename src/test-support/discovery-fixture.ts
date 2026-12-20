import { vi } from 'vitest';
import { DriveClient, type DriveMeta } from '../drive/drive-client';
import type { HttpRequest } from '../http';
import { MirrorIndex } from '../mirror/mirror-index';
import { Hydrator } from '../mirror/hydrator';
import { setConfigDir, type VaultOps } from '../mirror/tree-mirror';
import { SyncEngine } from '../panel/sync-engine';
import { SelectiveSyncState } from '../panel/selective-sync-state';
import { CreateManager } from '../panel/create-manager';
import { FolderRootSync, type DiscoveryProgress } from '../panel/folder-root-sync';
import { RemoteChangeSync } from '../panel/remote-change-sync';
import { PullManager } from '../panel/pull-manager';
import { IncrementalRootScan } from '../panel/incremental-root-scan';
import { ActivityStore } from '../panel/activity';
import type { WorkingRoot } from '../panel/working-root';
import { errorText } from '../util/error-text';

type FixtureChange = Pick<DriveMeta, 'id'> & Partial<DriveMeta> & { trashed?: boolean };

const FOLDER = 'application/vnd.google-apps.folder';
export const item = (id: string, name: string, parent = 'ROOT', folder = false): DriveMeta => ({ id, name, parents: [parent], mimeType: folder ? FOLDER : 'text/markdown', modifiedTime: 't', headRevisionId: 'r', size: '15' });
export const metrics = { saves: 0, bytes: 0 };
const adapter = () => { let data: Record<string, unknown> = {}; return { load: async () => data, save: async (next: Record<string, unknown>) => { data = structuredClone(next); metrics.saves++; metrics.bytes += JSON.stringify(next).length; } }; };

export async function discoveryFixture(items: DriveMeta[]) {
  setConfigDir('.obsidian');
  let root: WorkingRoot = { id: 'ROOT', name: 'LifeOS' };
  const files = new Map<string, string>(); const folders = new Set<string>();
  const requests: HttpRequest[] = [];
  let beforeRequest: (request: HttpRequest) => Promise<void> = async () => {};
  let pageSize = 1000;
  let changes: FixtureChange[] = [];
  let changesStatus = 200;
  let now = 0;
  let replayable = false;
  const history: FixtureChange[][] = [];
  const rejectedTokens = new Set<string>();
  const checkpoints = { index: adapter(), state: adapter(), cursor: adapter() };
  const reasons: string[] = [];
  const deleted = new Map<string, string>();
  const incomplete = new Set<string>();
  const pendingLocal = new Set<string>();
  const pendingDeletes = new Set<string>();
  const remoteText = new Map<string, string>();
  const metas = new Map([item('ROOT', 'LifeOS', 'OUTSIDE', true), ...items].map(n => [n.id, n]));
  const http = vi.fn(async (request: HttpRequest) => {
    requests.push(request);
    const latency = Number(process.env.SYNC_BENCHMARK_LATENCY_MS ?? 0);
    if (latency) await new Promise(resolve => setTimeout(resolve, latency));
    await beforeRequest(request);
    const url = new URL(request.url); let body: unknown;
    const page = url.searchParams.get('pageToken') ?? '';
    if (url.pathname.endsWith('/changes/startPageToken')) body = { startPageToken: replayable ? String(history.length) : 'start' };
    else if (url.pathname.endsWith('/changes') && (changesStatus !== 200 || rejectedTokens.has(page))) {
      const status = rejectedTokens.has(page) ? 410 : changesStatus;
      const text = JSON.stringify({ error: { code: status, message: 'Synthetic Changes failure' } });
      return { status, text, json: <T>() => JSON.parse(text) as T };
    }
    else if (url.pathname.endsWith('/changes')) {
      const entries = replayable ? history.slice(Number(page)).flat() : changes;
      body = { changes: entries.map(file => ({ fileId: file.id, file })), newStartPageToken: replayable ? String(history.length) : 'next' };
      changes = [];
    }
    else if (url.pathname.endsWith('/files')) {
      const parent = /^'([^']+)' in parents/.exec(url.searchParams.get('q') ?? '')?.[1];
      const children = items.filter(n => metas.has(n.id) && n.parents?.includes(parent ?? ''));
      const offset = Number(url.searchParams.get('pageToken') ?? 0);
      body = { files: children.slice(offset, offset + pageSize), ...(parent && incomplete.has(parent) ? { incompleteSearch: true } : {}), ...(offset + pageSize < children.length ? { nextPageToken: String(offset + pageSize) } : {}) };
    } else if (url.searchParams.get('alt') === 'media') body = remoteText.get(url.pathname.split('/').pop() ?? '') ?? 'downloaded note';
    else body = metas.get(url.pathname.split('/').pop() ?? '');
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    return { status: body === undefined ? 404 : 200, text, json: <T>() => JSON.parse(text) as T };
  });
  const drive = new DriveClient(http, async () => 'fixture-only', 'root', { syncRoot: () => root.id, scopeIdentity: () => root });
  const under = (path: string, prefix: string) => path === prefix || path.startsWith(prefix + '/');
  const vault: VaultOps = {
    exists: async p => files.has(p) || folders.has(p), createFolder: async p => { folders.add(p); },
    createStub: async p => { files.set(p, ''); },
    createText: async (p, content) => {
      if (files.has(p) || folders.has(p)) throw new Error(`File already exists locally: ${p}`);
      files.set(p, content);
    },
    writeText: async (p, content) => { files.set(p, content); },
    writeBinary: async () => {}, readText: async p => files.get(p) ?? '', readBinary: async () => new ArrayBuffer(0),
    remove: async p => { files.delete(p); folders.delete(p); },
    rename: async (from, to) => {
      for (const [path, text] of [...files]) if (under(path, from)) {
        files.delete(path); files.set(to + path.slice(from.length), text);
      }
      for (const path of [...folders]) if (under(path, from)) {
        folders.delete(path); folders.add(to + path.slice(from.length));
      }
    },
    isEmptyFolder: path => folders.has(path) && ![...folders, ...files.keys()].some(child => child.startsWith(path + '/')),
    listChildren: parent => [...folders].map(path => ({ path, isFolder: true }))
      .concat([...files.keys()].map(path => ({ path, isFolder: false })))
      .filter(({ path }) => path.split('/').slice(0, -1).join('/') === parent)
      .map(({ path, isFolder }) => ({ name: path.split('/').pop()!, isFolder })),
  };
  const restart = async () => {
    const index = new MirrorIndex(checkpoints.index); await index.load();
    const state = new SelectiveSyncState(checkpoints.state); await state.load();
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state,
      { notesOnlyAutomaticDownloads: true, isPendingDelete: id => pendingDeletes.has(id) });
    const pull = new PullManager({ vault, drive, index, state, hasLocalPending: path => pendingLocal.has(path) });
    const create = new CreateManager({ index, state, drive, vault, rootId: () => root.id, autoUpload: () => true });
    const activity = new ActivityStore(); let job: ReturnType<ActivityStore['start']>;
    const progress: DiscoveryProgress[] = [];
    const sync = new FolderRootSync({ root: () => root, drive, engine, create, vault,
      onStart: (cancel, reason) => { reasons.push(reason); job = activity.start('Discovery', () => cancel.cancel()); },
      onProgress: update => { progress.push(update); job.progress(update.filesProcessed, 0, update.current, `${update.foldersListed}/${update.foldersFound} folders`); },
      onFinish: error => { if (error) job.fail(errorText(error)); else job.finish('Done'); },
    });
    const remote = new RemoteChangeSync({ drive, index, state, rootId: () => root.id, adapter: checkpoints.cursor, now: () => now,
      vault: { ...vault, trashEmptyFolderToVault: async (path, assertSafe) => {
        if (!vault.isEmptyFolder(path)) return false;
        assertSafe(); folders.delete(path); return true;
      }, trashToVault: async (prefix, assertSafe) => {
        assertSafe?.();
        for (const [path, text] of [...files]) if (under(path, prefix)) { files.delete(path); deleted.set(path, text); }
        for (const path of [...folders]) if (under(path, prefix)) folders.delete(path);
      } }, pull });
    await remote.load();
    const scanner = new IncrementalRootScan({
      root: () => root, verifiedAt: remote.verifiedInventoryAt(), changes: context => remote.scan(context),
      discover: (reason, token, options) => sync.sync(token, reason, options), sweepLocal: (valid, onItem) => sync.sweepLocal(valid, onItem), now: () => now,
    });
    return { sync, remote, scanner, progress, activity, state, index, engine };
  };
  return { ...await restart(), restart, files, folders, requests, metas, reasons, deleted, checkpoints, incomplete, pendingLocal, pendingDeletes,
    failChanges: (status: number) => { changesStatus = status; },
    changes: (entries: FixtureChange[]) => {
      if (replayable) history.push(structuredClone(entries));
      else changes = entries;
    },
    replayable: () => { replayable = true; },
    rejectToken: (token: string) => { rejectedTokens.add(token); },
    time: (value: number) => { now = value; },
    add: (entry: DriveMeta) => { items.push(entry); metas.set(entry.id, entry); },
    setRemoteText: (id: string, content: string) => { remoteText.set(id, content); },
    before: (callback: typeof beforeRequest) => { beforeRequest = callback; },
    paginate: (size: number) => { pageSize = size; },
    changeRoot: () => { root = { id: 'OTHER', name: 'Other' }; metas.set('OTHER', item('OTHER', 'Other', 'OUTSIDE', true)); },
  };
}
