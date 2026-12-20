import type { ContentReference } from './artifacts';
import { describe, expect, it } from 'vitest';
import { SyncEngineV2 } from './engine';
import { fingerprint, type Baseline, type Binding, type FolderReceipt, type Status } from './model';
import { SyncStore } from './store';
import { MockGoogleDrive } from './testing/mock-drive';
import { MemoryPersistence } from './testing/memory-persistence';
import { MockVault } from './testing/mock-vault';

const binding: Binding = { accountId: 'account-1', rootId: 'root-folder', deviceId: 'device-1', vaultId: 'vault-1', epoch: 1 };
const encode = (text: string) => new TextEncoder().encode(text);
async function fixture(options: { notesOnly?: boolean; concurrency?: number; drive?: MockGoogleDrive; binding?: Binding } = {}) {
  const drive = options.drive ?? new MockGoogleDrive();
  const vault = new MockVault();
  const disk = new MemoryPersistence();
  let now = 0;
  const connection = options.binding ?? binding;
  const restart = async () => {
    const store = await SyncStore.open(disk, connection);
    const engine = new SyncEngineV2(store, drive, vault, connection, { configDir: '.obsidian', ...options, now: () => now });
    return { store, engine };
  };
  return { drive, vault, disk, ...await restart(), restart, advance: (ms = 1000) => { now += ms; } };
}
function gate() {
  let release!: () => void;
  let entered!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { entered = resolve; });
  return { wait, reached, release, entered };
}

describe('first-principles V2 sync through the coordinator', () => {
  it('updates subscribed pending counts after a durable local capture finishes', async () => {
    const f = await fixture(); await f.engine.sync(); const snapshots: Status[] = [];
    f.engine.subscribe(status => snapshots.push(status)); f.vault.set('note.md', 'content');
    await f.engine.observeLocal('note.md');
    const pending = f.store.count('local:') + f.store.count('work:') + f.store.count('capturePending:');
    expect(f.engine.snapshot().pending).toBe(pending); expect(snapshots.at(-1)!.pending).toBe(pending);
  });
  it('releases an unacknowledged downloaded artifact on owner cancellation and retains retry intent', async () => {
    const f = await fixture(); await f.drive.file('note.md', 'content'); const controller = new AbortController();
    f.drive.afterRequest = async request => { if (request.operation === 'download') controller.abort(); };
    await expect(f.engine.sync({ signal: controller.signal })).rejects.toThrow('cancelled'); await f.engine.whenIdle();
    expect(f.vault.artifacts.files.size).toBe(0); expect(f.store.count('work:')).toBe(1);
    f.drive.afterRequest = undefined; await (await f.restart()).engine.sync(); expect(f.vault.text('note.md')).toBe('content');
  });
  it('retries artifact cleanup after restart without repeating acknowledged transfers', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'content');
    const remove = f.vault.artifacts.remove.bind(f.vault.artifacts); let fail = true;
    f.vault.artifacts.remove = async ref => { if (fail) { fail = false; throw new Error('temporary cleanup failure'); } await remove(ref); };
    await f.engine.sync(); expect(f.store.count('cleanup:')).toBe(1);
    const restarted = await f.restart(); await restarted.engine.sync();
    expect(restarted.store.count('cleanup:')).toBe(0); expect(f.vault.artifacts.files.size).toBe(0); expect(f.drive.count('download', id)).toBe(1);
  });
  it('does not enqueue a released generation when local content changes during ID allocation', async () => {
    const f = await fixture(); f.vault.set('note.md', 'OLDER', 1);
    const held = gate(); let first = true;
    f.drive.beforeRequest = async request => { if (request.operation === 'allocateId' && first) { first = false; held.entered(); await held.wait; } };
    const syncing = f.engine.sync(); await held.reached;
    f.vault.set('note.md', 'NEWER', 2); await f.engine.observeLocal('note.md'); held.release(); await syncing;
    expect([...f.drive.files.values()].filter(file => file.name === 'note.md')).toHaveLength(1);
    const remote = [...f.drive.files.values()].find(file => file.name === 'note.md')!;
    expect(f.drive.text(remote.id)).toBe('NEWER'); expect(f.store.count('work:')).toBe(0);
  });
  it('releases snapshots adopted as already equal instead of retaining another vault copy', async () => {
    const f = await fixture(); f.vault.set('note.md', 'SAME'); await f.drive.file('note.md', 'SAME');
    await f.engine.sync(); expect(f.vault.artifacts.files.size).toBe(0); expect(f.store.count('local:')).toBe(0);
  });
  it('blocks descendants of ambiguous Drive folders and resumes after names are fixed', async () => {
    const f = await fixture(); const original = f.drive.folder('same'); await f.drive.file('old.md', 'old', original); await f.engine.sync();
    const duplicate = f.drive.folder('same'); await f.drive.file('new.md', 'new', original); await f.engine.sync();
    expect(f.vault.text('same/new.md')).toBeUndefined();
    f.drive.move(duplicate, f.drive.rootId, 'other'); f.advance(); await f.engine.sync();
    expect(f.vault.text('same/new.md')).toBe('new');
  });
  it('recovers interrupted same-metadata capture on the first restart pass', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync(); await f.engine.observeLocal('note.md');
    const before = f.vault.files.get('note.md')!; f.vault.set('note.md', 'MINE', before.mtime);
    const read = f.vault.read.bind(f.vault); f.vault.read = async () => { throw new Error('interrupted capture'); };
    await f.engine.observeLocal('note.md'); f.vault.read = read;
    await (await f.restart()).engine.sync(); expect(f.drive.text(id)).toBe('MINE');
  });
  it('bounds local capture and coalesces repeated events while preserving the newest edit', async () => {
    const f = await fixture(); await f.engine.sync();
    f.vault.set('one.md', 'OLDER', 1); f.vault.set('two.md', 'SECOND', 1);
    const held = gate(); const read = f.vault.read.bind(f.vault); let active = 0, maximum = 0, first = true;
    f.vault.read = async path => {
      active++; maximum = Math.max(maximum, active);
      try { const bytes = await read(path); if (path === 'one.md' && first) { first = false; held.entered(); await held.wait; } return bytes; }
      finally { active--; }
    };
    const one = f.engine.observeLocal('one.md'); await held.reached;
    const two = f.engine.observeLocal('two.md');
    f.vault.set('one.md', 'NEWER', 2); const latest = f.engine.observeLocal('one.md');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(maximum).toBe(1);
    held.release(); await Promise.all([one, two, latest]); await f.engine.sync();
    const remote = [...f.drive.files.values()].find(file => file.name === 'one.md')!;
    expect(f.drive.text(remote.id)).toBe('NEWER'); expect(f.store.count('capturePending:')).toBe(0);
  });
  it('isolates an unreadable local attachment and retries it after restart', async () => {
    const f = await fixture({ notesOnly: true });
    f.vault.set('bad.mp4', 'video'); f.vault.set('good.md', 'note');
    const read = f.vault.read.bind(f.vault);
    f.vault.read = async path => { if (path === 'bad.mp4') throw new Error('unsupported attachment read'); return read(path); };
    expect((await f.engine.sync()).phase).toBe('blocked');
    expect([...f.drive.files.values()].some(file => file.name === 'good.md')).toBe(true);
    expect(f.store.count('scanIssue:')).toBe(1);
    f.vault.read = read; await (await f.restart()).engine.sync();
    expect([...f.drive.files.values()].some(file => file.name === 'bad.mp4')).toBe(true);
  });
  it('retires a resolved namespace issue after fresh complete sibling verification', async () => {
    const f = await fixture(); await f.drive.file('note.md', 'one'); const other = await f.drive.file('note.md', 'two');
    await f.engine.sync(); expect(f.vault.text('note.md')).toBeUndefined();
    f.drive.move(other, f.drive.rootId, 'other.md'); await f.engine.sync();
    expect(f.vault.text('note.md')).toBe('one'); expect(f.vault.text('other.md')).toBe('two');
    expect((await (await f.restart()).engine.sync({ fullCheck: true })).phase).toBe('idle');
  });
  it('restarts only the listing whose saved continuation was rejected', async () => {
    const f = await fixture(); f.drive.pageSize = 1;
    const paged = f.drive.folder('paged'); const healthy = f.drive.folder('healthy');
    await f.drive.file('a.md', 'a', paged); await f.drive.file('b.md', 'b', paged); await f.drive.file('ok.md', 'ok', healthy);
    let interrupted = false;
    f.drive.beforeRequest = async request => { if (!interrupted && request.operation === 'list' && request.id === paged && request.pageToken) { interrupted = true; throw new Error('offline'); } };
    await f.engine.sync(); const healthyLists = f.drive.count('list', healthy); f.drive.rejectedTokens.add('p:1'); f.advance();
    // A fresh listing receives a usable continuation; only the saved token is stale.
    f.drive.beforeRequest = async request => { if (request.operation === 'list' && request.id === paged && !request.pageToken) f.drive.rejectedTokens.delete('p:1'); };
    await (await f.restart()).engine.sync(); f.drive.rejectedTokens.delete('p:1'); f.advance();
    await (await f.restart()).engine.sync();
    expect(f.vault.text('paged/a.md')).toBe('a'); expect(f.vault.text('paged/b.md')).toBe('b');
    expect(f.drive.requests.filter(request => request.operation === 'list' && request.id === paged && !request.pageToken)).toHaveLength(2);
    expect(f.drive.count('list', healthy)).toBe(healthyLists);
  });
  it('keeps completed download staging bounded instead of retaining vault contents', async () => {
    const f = await fixture();
    for (let i = 0; i < 20; i++) await f.drive.file(`file-${i}.md`, `content-${i}`);
    await f.engine.sync();
    expect(f.vault.artifacts.files.size).toBe(0);
    expect(f.store.count('work:')).toBe(0);
    // Inspecting issue metadata does not read any artifacts.
    const reads = f.vault.artifacts.reads; f.store.entries('conflict:', 30); f.store.entries('work:', 30);
    expect(f.vault.artifacts.reads).toBe(reads);
  });
  it('downloads nested folders and does no content/listing work on an unchanged poll or restart', async () => {
    const f = await fixture();
    const folder = f.drive.folder('nested');
    const id = await f.drive.file('note.md', 'hello', folder);
    expect((await f.engine.sync()).phase).toBe('idle');
    expect(f.vault.text('nested/note.md')).toBe('hello');
    const lists = f.drive.count('list'); const downloads = f.drive.count('download'); const installs = f.vault.installs;
    await f.engine.sync();
    await (await f.restart()).engine.sync();
    expect(f.drive.count('list')).toBe(lists);
    expect(f.drive.count('download')).toBe(downloads);
    expect(f.vault.installs).toBe(installs);
    expect(f.store.get<Baseline>(`base:${id}`)?.remoteContentId).toBe(f.drive.files.get(id)?.contentId);
  });

  it('keeps successful folder receipts and transfers when a sibling folder fails', async () => {
    const f = await fixture();
    const good = f.drive.folder('good'); const bad = f.drive.folder('bad');
    const goodFile = await f.drive.file('a.md', 'good', good);
    await f.drive.file('b.md', 'bad', bad);
    f.drive.failNext('list', bad);
    expect((await f.engine.sync()).phase).toBe('blocked');
    expect(f.vault.text('good/a.md')).toBe('good');
    expect(f.vault.text('bad/b.md')).toBeUndefined();
    expect(f.store.get<FolderReceipt>(`receipt:${good}`)?.complete).toBe(true);
    const rootCalls = f.drive.count('list', f.drive.rootId);
    const goodCalls = f.drive.count('list', good);
    f.advance();
    await (await f.restart()).engine.sync();
    expect(f.vault.text('bad/b.md')).toBe('bad');
    expect(f.drive.count('download', goodFile)).toBe(1);
    expect(f.drive.count('list', good)).toBe(goodCalls);
    expect(f.drive.count('list', f.drive.rootId)).toBe(rootCalls);
  });

  it('resumes a saved listing page rather than starting its folder again', async () => {
    const f = await fixture(); f.drive.pageSize = 1;
    const folder = f.drive.folder('paged');
    await f.drive.file('a.md', 'a', folder); await f.drive.file('b.md', 'b', folder);
    let failed = false;
    f.drive.beforeRequest = async request => {
      if (!failed && request.operation === 'list' && request.id === folder && request.pageToken) { failed = true; throw new Error('page two unavailable'); }
    };
    await f.engine.sync();
    expect(f.store.get<FolderReceipt>(`folder:${folder}`)?.nextPageToken).toBe('p:1');
    expect(f.vault.text('paged/a.md')).toBeUndefined();
    f.advance();
    await (await f.restart()).engine.sync();
    expect(f.vault.text('paged/a.md')).toBe('a'); expect(f.vault.text('paged/b.md')).toBe('b');
    expect(f.drive.requests.filter(r => r.operation === 'list' && r.id === folder && !r.pageToken)).toHaveLength(1);
  });

  it('retries only the failed download, not already installed files', async () => {
    const f = await fixture();
    const good = await f.drive.file('a.md', 'a'); const bad = await f.drive.file('b.md', 'b');
    f.drive.failNext('download', bad);
    await f.engine.sync(); f.advance();
    await (await f.restart()).engine.sync();
    expect(f.drive.count('download', good)).toBe(1); expect(f.drive.count('download', bad)).toBe(2);
    expect(f.vault.text('b.md')).toBe('b');
  });

  it('uploads new local content and later edits without relisting folders', async () => {
    const f = await fixture(); f.vault.set('new.md', 'first', 1);
    await f.engine.sync();
    const created = [...f.drive.files.values()].find(file => file.name === 'new.md')!;
    expect(f.drive.text(created.id)).toBe('first');
    const lists = f.drive.count('list');
    f.vault.set('new.md', 'second', 2); await f.engine.observeLocal('new.md');
    await f.engine.sync();
    expect(f.drive.text(created.id)).toBe('second');
    expect(f.drive.count('list')).toBe(lists);
    expect(f.drive.revisions.get(created.id)?.filter(r => r.retained)).toHaveLength(2);
  });

  it('probes a create that succeeded before its response was lost', async () => {
    const f = await fixture(); f.vault.set('new.md', 'payload', 1);
    f.drive.failNext('create', undefined, 'after');
    await f.engine.sync();
    const lists = f.drive.count('list'); f.advance();
    await (await f.restart()).engine.sync();
    expect([...f.drive.files.values()].filter(file => file.name === 'new.md')).toHaveLength(1);
    expect(f.drive.count('create')).toBe(1);
    expect(f.drive.count('list')).toBeGreaterThanOrEqual(lists);
    expect(f.disk.records.has('local:new.md')).toBe(false);
  });

  it('verifies an uncertain upload without transferring the captured generation twice', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'base');
    await f.engine.sync();
    f.vault.set('note.md', 'edited', 2); await f.engine.observeLocal('note.md');
    f.drive.failNext('upload', id, 'after');
    await f.engine.sync(); f.advance();
    await (await f.restart()).engine.sync();
    expect(f.drive.text(id)).toBe('edited'); expect(f.drive.count('upload', id)).toBe(1);
  });

  it('preserves a newer local generation while an older upload finishes', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'base'); await f.engine.sync();
    f.vault.set('note.md', 'first', 2); await f.engine.observeLocal('note.md');
    f.drive.afterRequest = async request => {
      if (request.operation === 'upload') { f.drive.afterRequest = undefined; f.vault.set('note.md', 'newer', 3); await f.engine.observeLocal('note.md'); }
    };
    await f.engine.sync();
    expect(f.disk.records.has('local:note.md')).toBe(true);
    await f.engine.sync(); expect(f.drive.text(id)).toBe('newer');
  });

  it('blocks the P1 offline same-size/same-mtime edit and keeps both versions after another restart', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync();
    // Establish cached inexpensive metadata before stopping the first engine.
    await (await f.restart()).engine.sync();
    const previous = f.vault.files.get('note.md')!;
    f.vault.set('note.md', 'MINE', previous.mtime);
    await f.drive.externalEdit(id, 'THEM');
    const restarted = await f.restart();
    const baseline = restarted.store.get<Baseline>(`base:${id}`);
    expect((await restarted.engine.sync()).phase).toBe('blocked');
    expect(f.vault.text('note.md')).toBe('MINE');
    const next = await f.restart(); await next.engine.sync();
    const conflict = next.store.get<{ local: ContentReference; remote: ContentReference }>('conflict:note.md')!;
    expect(new TextDecoder().decode(await f.vault.artifacts.read(conflict.local))).toBe('MINE');
    expect(new TextDecoder().decode(await f.vault.artifacts.read(conflict.remote))).toBe('THEM');
    expect(next.store.get(`base:${id}`)).toEqual(baseline);
    expect(f.drive.count('download', id)).toBe(2);
  });

  it('protects an edit between fingerprint comparison and guarded replacement', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync();
    await f.drive.externalEdit(id, 'THEM');
    f.vault.beforeInstall = async () => { f.vault.beforeInstall = undefined; f.vault.set('note.md', 'MINE'); };
    await f.engine.sync();
    expect(f.vault.text('note.md')).toBe('MINE'); expect(f.store.get('conflict:note.md')).toBeDefined();
  });

  it('does not replace an existing unknown-baseline file; equal initial bytes may be adopted', async () => {
    const f = await fixture(); await f.drive.file('different.md', 'remote'); await f.drive.file('equal.md', 'same');
    f.vault.set('different.md', 'local'); f.vault.set('equal.md', 'same');
    await f.engine.sync();
    expect(f.vault.text('different.md')).toBe('local'); expect(f.store.get('conflict:different.md')).toBeDefined();
    expect(f.store.get('conflict:equal.md')).toBeUndefined(); expect(f.drive.count('upload')).toBe(0);
  });

  it('detects duplicate and case/Unicode aliases before writing affected paths', async () => {
    const f = await fixture();
    await f.drive.file('Note.md', 'one'); await f.drive.file('note.md', 'two');
    await f.drive.file('café.md', 'one'); await f.drive.file('cafe\u0301.md', 'two');
    await f.drive.file('safe.md', 'safe');
    await f.engine.sync();
    expect(f.vault.text('Note.md')).toBeUndefined(); expect(f.vault.text('café.md')).toBeUndefined();
    expect(f.vault.text('safe.md')).toBe('safe');
  });

  it('does not infer a local deletion from loss of access, and preserves local edits', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'base'); await f.engine.sync();
    f.vault.set('note.md', 'offline edit', 3); await f.engine.observeLocal('note.md');
    f.drive.remove(id, true); await f.engine.sync();
    expect(f.vault.text('note.md')).toBe('offline edit'); expect(f.drive.count('create')).toBe(0);
    expect(f.store.get('conflict:note.md')).toBeDefined();
  });

  it('discovers existing descendants when a folder moves into the working root', async () => {
    const f = await fixture(); await f.engine.sync();
    const outside = f.drive.folder('outside', f.drive.rootId, 'outside');
    // Place outside at an unrelated account root using the simulator graph.
    f.drive.files.set(outside, { ...f.drive.files.get(outside)!, parentId: null });
    const incoming = f.drive.folder('incoming', outside); await f.drive.file('note.md', 'hello', incoming);
    f.drive.move(incoming, f.drive.rootId);
    await f.engine.sync(); expect(f.vault.text('incoming/note.md')).toBe('hello');
  });

  it('fresh boundary checks block queued content after its folder moves out', async () => {
    const f = await fixture(); const folder = f.drive.folder('nested'); const id = await f.drive.file('note.md', 'base', folder);
    f.drive.failNext('download', id); await f.engine.sync();
    f.drive.files.set(folder, { ...f.drive.files.get(folder)!, parentId: null });
    f.advance(); await f.engine.sync();
    expect(f.vault.text('nested/note.md')).toBeUndefined(); expect(f.drive.count('download', id)).toBe(1);
  });

  it('notes-only discovery leaves attachments on Drive while local attachments still upload', async () => {
    const f = await fixture({ notesOnly: true });
    await f.drive.file('note.md', 'note'); await f.drive.file('image.png', new Uint8Array([1, 2, 3]));
    f.vault.set('local.pdf', new Uint8Array([9, 8, 7])); await f.engine.sync();
    expect(f.vault.text('note.md')).toBe('note'); expect(f.vault.files.has('image.png')).toBe(false);
    expect([...f.drive.files.values()].some(file => file.name === 'local.pdf')).toBe(true);
  });

  it('does not download an incomplete sibling listing or upload into its uncertain namespace', async () => {
    const f = await fixture(); await f.drive.file('remote.md', 'remote'); f.vault.set('local.md', 'local');
    f.drive.incompleteFolders.add(f.drive.rootId); await f.engine.sync();
    expect(f.drive.count('download')).toBe(0); expect(f.drive.count('create')).toBe(0);
  });

  it('refuses a different authenticated account before discovery or transfer', async () => {
    const f = await fixture(); f.drive.accountId = 'other-account';
    await expect(f.engine.sync()).rejects.toThrow('account'); expect(f.drive.count('list')).toBe(0);
  });

  it('rejects a repeated page token rather than looping or marking the folder complete', async () => {
    const f = await fixture(); const original = f.drive.list.bind(f.drive);
    f.drive.list = async (id, page) => ({ ...await original(id, page), nextPageToken: 'same-token' });
    await f.engine.sync();
    expect(f.store.count('receipt:')).toBe(0); expect(f.store.count('folder:')).toBe(1);
  });

  it('retention exhaustion leaves recoverable upload intent and does not lose local content', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'base'); await f.engine.sync();
    f.drive.retentionLimit = 0; f.vault.set('note.md', 'local'); await f.engine.observeLocal('note.md');
    await f.engine.sync();
    expect(f.drive.text(id)).toBe('base'); expect(f.vault.text('note.md')).toBe('local');
    expect(f.store.get('local:note.md')).toBeDefined(); expect(f.store.count('work:')).toBe(1);
  });

  it('isolates joining-caller cancellation and publishes the current live snapshot to late subscribers', async () => {
    const f = await fixture(); await f.drive.file('note.md', 'hello');
    const held = gate();
    f.drive.beforeRequest = async request => { if (request.operation === 'list') { held.entered(); await held.wait; } };
    const ownerStates: Status[] = []; const owner = f.engine.sync({ onStatus: s => ownerStates.push(s) });
    await held.reached;
    const joinedStates: Status[] = []; const controller = new AbortController();
    const joined = f.engine.sync({ signal: controller.signal, onStatus: s => joinedStates.push(s) });
    expect(joinedStates[0]).toEqual(ownerStates.at(-1));
    controller.abort(); await expect(joined).rejects.toThrow('cancelled');
    held.release(); await owner;
    expect(f.vault.text('note.md')).toBe('hello'); expect(f.drive.count('download')).toBe(1);
  });

  it('owner cancellation preserves an uncertain create for restart recovery', async () => {
    const f = await fixture(); f.vault.set('new.md', 'local'); const held = gate();
    f.drive.afterRequest = async request => { if (request.operation === 'create') { held.entered(); await held.wait; } };
    const controller = new AbortController(); const owner = f.engine.sync({ signal: controller.signal });
    await held.reached; controller.abort(); await expect(owner).rejects.toThrow('cancelled');
    held.release(); f.drive.afterRequest = undefined;
    // Joining waits for the cancelled owner to settle before starting recovery.
    f.advance(); await f.engine.sync();
    expect(f.drive.count('create')).toBe(1); expect(f.store.count('work:')).toBe(0);
  });

  it('bounds content concurrency while independent transfers continue', async () => {
    const f = await fixture({ concurrency: 2 });
    for (let i = 0; i < 8; i++) await f.drive.file(`${i}.md`, `data ${i}`);
    let active = 0; let maximum = 0;
    f.drive.beforeRequest = async request => { if (request.operation === 'download') { active++; maximum = Math.max(active, maximum); await Promise.resolve(); } };
    f.drive.afterRequest = async request => { if (request.operation === 'download') active--; };
    await f.engine.sync(); expect(maximum).toBeLessThanOrEqual(2); expect(f.vault.installs).toBe(8);
  });

  it('retains prior device bytes as recovery history after a remote update', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'old'); await f.engine.sync();
    await f.drive.externalEdit(id, 'new'); await f.engine.sync();
    const history = f.store.entries<ContentReference>('history:');
    const versions = await Promise.all(history.map(async ([, ref]) => new TextDecoder().decode(await f.vault.artifacts.read(ref))));
    expect(versions).toContain('old');
  });


  it('supersedes an older staged download when Drive advanced before retry', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync();
    await f.drive.externalEdit(id, 'OLD REMOTE');
    const read = f.vault.read.bind(f.vault); let fail = true;
    f.vault.read = async path => { if (fail) { fail = false; throw new Error('temporary disk failure'); } return read(path); };
    await f.engine.sync();
    await f.drive.externalEdit(id, 'LATEST REMOTE'); f.advance();
    const restarted = await f.restart(); await restarted.engine.sync(); await restarted.engine.sync();
    expect(f.vault.text('note.md')).toBe('LATEST REMOTE');
    expect(f.drive.text(id)).toBe('LATEST REMOTE');
    expect(restarted.store.get<Baseline>(`base:${id}`)?.remoteContentId).toBe(f.drive.files.get(id)?.contentId);
  });

  it('never uploads historical clean bytes after resuming a staged remote update', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync();
    await f.drive.externalEdit(id, 'REMOTE');
    const read = f.vault.read.bind(f.vault); let fail = true;
    f.vault.read = async path => { if (fail) { fail = false; throw new Error('temporary disk failure'); } return read(path); };
    await f.engine.sync(); f.advance();
    const restarted = await f.restart(); await restarted.engine.sync(); await restarted.engine.sync();
    expect(f.vault.text('note.md')).toBe('REMOTE'); expect(f.drive.text(id)).toBe('REMOTE');
    expect(f.drive.count('upload')).toBe(0);
  });

  it('preserves newer local intent when an older failed upload becomes a remote conflict', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync();
    f.vault.set('note.md', 'FIRST', 2); await f.engine.observeLocal('note.md'); f.drive.failNext('upload', id); await f.engine.sync();
    f.vault.set('note.md', 'NEWER', 3); await f.engine.observeLocal('note.md'); await f.drive.externalEdit(id, 'THEIRS');
    f.advance(); await f.engine.sync();
    const restarted = await f.restart(); await restarted.engine.sync();
    expect(f.vault.text('note.md')).toBe('NEWER');
    const intent = restarted.store.get<{ content: ContentReference }>('local:note.md')!;
    expect(new TextDecoder().decode(await f.vault.artifacts.read(intent.content))).toBe('NEWER');
    const conflict = restarted.store.get<{ local: ContentReference }>('conflict:note.md')!;
    expect(new TextDecoder().decode(await f.vault.artifacts.read(conflict.local))).toBe('NEWER');
  });

  it('blocks previously queued work when the destination became ambiguous', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'ONE');
    f.drive.failNext('download', id); await f.engine.sync();
    await f.drive.file('NOTE.md', 'TWO'); f.advance(); await f.engine.sync();
    expect(f.vault.text('note.md')).toBeUndefined();
    expect(f.drive.count('download', id)).toBe(1);
  });

  it('blocks queued creation if another identity occupied the path before retry', async () => {
    const f = await fixture(); f.vault.set('note.md', 'mine'); f.drive.failNext('create'); await f.engine.sync();
    await f.drive.file('note.md', 'theirs'); f.advance(); await f.engine.sync();
    expect([...f.drive.files.values()].filter(file => file.name === 'note.md')).toHaveLength(1);
    expect(f.vault.text('note.md')).toBe('mine');
  });

  it('resumes an installed file after failed baseline commit without another download or replacement', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'payload');
    f.vault.afterInstall = () => { f.vault.afterInstall = undefined; f.disk.failNext = 'before'; };
    await expect(f.engine.sync()).rejects.toThrow();
    expect(f.vault.text('note.md')).toBe('payload');
    f.advance(); const restarted = await f.restart(); await restarted.engine.sync();
    expect(f.drive.count('download', id)).toBe(1); expect(f.vault.installs).toBe(1);
    expect(restarted.store.get<Baseline>(`base:${id}`)?.localFingerprint).toBe(await fingerprint(encode('payload')));
  });

  it('does not advance the cursor when persisting its observations fails', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'base'); await f.engine.sync();
    const previous = f.disk.records.get('cursor'); await f.drive.externalEdit(id, 'new');
    f.drive.afterRequest = async request => { if (request.operation === 'changes') { f.drive.afterRequest = undefined; f.disk.failNext = 'before'; } };
    await expect(f.engine.sync()).rejects.toThrow();
    expect(f.disk.records.get('cursor')).toBe(previous);
    await (await f.restart()).engine.sync(); expect(f.vault.text('note.md')).toBe('new');
  });

  it('does not silently upload local case aliases', async () => {
    const f = await fixture(); f.vault.set('Note.md', 'one'); f.vault.set('note.md', 'two'); await f.engine.sync();
    expect(f.drive.count('create')).toBe(0); expect(f.store.count('conflict:')).toBeGreaterThan(0);
  });


  it('rejects an engine/store binding mismatch before any request', async () => {
    const f = await fixture();
    expect(() => new SyncEngineV2(f.store, f.drive, f.vault, { ...binding, epoch: 2 }, { configDir: '.obsidian' })).toThrow('binding');
    expect(f.drive.requests).toHaveLength(0);
  });

  it('keeps cancelled ownership until every admitted request drains', async () => {
    const f = await fixture({ concurrency: 2 });
    const first = await f.drive.file('a.md', 'a'); const second = await f.drive.file('b.md', 'b');
    const a = gate(); const b = gate();
    f.drive.afterRequest = async request => {
      if (request.operation === 'download' && request.id === first) { a.entered(); await a.wait; }
      if (request.operation === 'download' && request.id === second) { b.entered(); await b.wait; }
    };
    const controller = new AbortController(); const owner = f.engine.sync({ signal: controller.signal });
    await Promise.all([a.reached, b.reached]); controller.abort(); await expect(owner).rejects.toThrow('cancelled');
    a.release(); await new Promise(resolve => setTimeout(resolve, 0));
    const accounts = f.drive.count('account'); const recovery = f.engine.sync();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(f.drive.count('account')).toBe(accounts);
    b.release(); f.drive.afterRequest = undefined; await recovery;
    expect(f.store.get('completed')).toBe(2); expect(f.store.count('work:')).toBe(0);
  });

  it('polls an unchanged feed once without another durable write', async () => {
    const f = await fixture(); await f.drive.file('note.md', 'data'); await f.engine.sync();
    const changes = f.drive.count('changes'); const commits = f.disk.commits;
    await f.engine.sync();
    expect(f.drive.count('changes') - changes).toBe(1); expect(f.disk.commits).toBe(commits);
    expect(f.store.count('dirty:')).toBe(0);
  });

  it('keeps browser/config exclusions specific, including ordinary hidden attachments', async () => {
    const f = await fixture(); await f.drive.file('.draft.md', 'draft');
    const folder = f.drive.folder('.attachments'); await f.drive.file('image.png', 'image', folder);
    const config = f.drive.folder('.obsidian'); await f.drive.file('private.md', 'secret', config);
    await f.engine.sync();
    expect(f.vault.text('.draft.md')).toBe('draft'); expect(f.vault.text('.attachments/image.png')).toBe('image');
    expect(f.vault.text('.obsidian/private.md')).toBeUndefined();
  });


  it('does not turn a delayed pre-download observation into an upload of historical bytes', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync();
    const read = f.vault.read.bind(f.vault); const held = gate(); let first = true;
    f.vault.read = async path => {
      const bytes = await read(path);
      if (first) { first = false; held.entered(); await held.wait; }
      return bytes;
    };
    const observation = f.engine.observeLocal('note.md'); await held.reached;
    await f.drive.externalEdit(id, 'REMOTE'); await f.engine.sync(); held.release(); await observation;
    await f.engine.sync(); expect(f.vault.text('note.md')).toBe('REMOTE'); expect(f.drive.text(id)).toBe('REMOTE');
    expect(f.drive.count('upload')).toBe(0);
  });

  it('preserves a genuine user edit observed after installation but before acknowledgement', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync();
    await f.drive.externalEdit(id, 'REMOTE'); let observation: Promise<void> | undefined;
    f.vault.afterInstall = () => {
      f.vault.afterInstall = undefined; f.vault.set('note.md', 'USER', 10); observation = f.engine.observeLocal('note.md');
    };
    await f.engine.sync(); await observation; await f.engine.sync();
    expect(f.vault.text('note.md')).toBe('USER'); expect(f.drive.text(id)).toBe('USER');
  });

  it.each(['create', 'upload'] as const)('verifies an uncertain %s by reading bytes when the optional checksum is absent', async operation => {
    const f = await fixture();
    let id: string | undefined;
    if (operation === 'upload') { id = await f.drive.file('note.md', 'BASE'); await f.engine.sync(); }
    f.vault.set('note.md', 'LOCAL', 2); await f.engine.observeLocal('note.md');
    f.drive.failNext(operation, id, 'after'); await f.engine.sync();
    const get = f.drive.get.bind(f.drive);
    f.drive.get = async target => { const file = await get(target); return file && { ...file, fingerprint: undefined }; };
    f.advance(); const restarted = await f.restart(); await restarted.engine.sync();
    expect(restarted.store.count('conflict:')).toBe(0); expect(restarted.store.count('work:')).toBe(0);
    expect(f.drive.count(operation)).toBe(1);
  });


  it('creates local parent folders before nested files, and does not repeat successful parents after failure', async () => {
    const f = await fixture(); f.vault.set('new/deep/note.md', 'nested'); f.drive.failNext('create');
    await f.engine.sync();
    expect(f.drive.count('createFolder')).toBe(2); f.advance(); await (await f.restart()).engine.sync();
    expect(f.drive.count('createFolder')).toBe(2);
    const remote = [...f.drive.files.values()].find(file => file.name === 'note.md')!;
    expect(f.drive.text(remote.id)).toBe('nested');
  });

  it('recovers a folder create whose response was lost without making duplicate parents', async () => {
    const f = await fixture(); f.vault.set('new/note.md', 'nested'); f.drive.failNext('createFolder', undefined, 'after');
    await f.engine.sync(); f.advance(); await (await f.restart()).engine.sync();
    expect(f.drive.count('createFolder')).toBe(1);
    expect([...f.drive.files.values()].filter(file => file.name === 'new')).toHaveLength(1);
    expect([...f.drive.files.values()].filter(file => file.name === 'note.md')).toHaveLength(1);
  });

  it('blocks local directory aliases before creating their children', async () => {
    const f = await fixture(); f.vault.set('Folder/a.md', 'one'); f.vault.set('folder/b.md', 'two'); await f.engine.sync();
    expect(f.drive.count('createFolder')).toBe(0); expect(f.drive.count('create')).toBe(0);
  });


  it('preserves identity when a remote rename meets an edit at the old device path', async () => {
    const f = await fixture(); const id = await f.drive.file('old.md', 'BASE'); await f.engine.sync();
    f.vault.set('old.md', 'LOCAL', 2); await f.engine.observeLocal('old.md'); f.drive.move(id, f.drive.rootId, 'new.md');
    await f.engine.sync();
    expect(f.drive.count('create')).toBe(0); expect(f.vault.text('old.md')).toBe('LOCAL');
    expect(f.store.count('conflict:')).toBeGreaterThan(0); expect(f.drive.text(id)).toBe('BASE');
  });

  it('honors cancellation triggered synchronously by the initial subscriber', async () => {
    const f = await fixture(); const controller = new AbortController();
    const work = f.engine.sync({ signal: controller.signal, onStatus: () => controller.abort() });
    await expect(work).rejects.toThrow('cancelled');
    expect(f.drive.count('account')).toBe(0);
  });

  it('preserves versions across independent devices editing concurrently', async () => {
    const drive = new MockGoogleDrive(); const id = await drive.file('note.md', 'BASE');
    const a = await fixture({ drive }); const b = await fixture({ drive, binding: { ...binding, deviceId: 'device-2' } });
    await a.engine.sync(); await b.engine.sync();
    a.vault.set('note.md', 'DEVICE A', 2); b.vault.set('note.md', 'DEVICE B', 2);
    await a.engine.observeLocal('note.md'); await b.engine.observeLocal('note.md');
    await Promise.all([a.engine.sync(), b.engine.sync()]);
    const retained = drive.revisions.get(id)?.filter(r => r.retained).map(r => new TextDecoder().decode(r.bytes)) ?? [];
    for (const [device, value] of [[a, 'DEVICE A'], [b, 'DEVICE B']] as const) {
      const preserved = retained.includes(value) || device.vault.text('note.md') === value;
      expect(preserved).toBe(true);
    }
    expect(a.vault.text('note.md')).toBe('DEVICE A'); expect(b.vault.text('note.md')).toBe('DEVICE B');
  });


  it('finishes an installed-but-unacknowledged version before applying a newer remote version', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync();
    await f.drive.externalEdit(id, 'FIRST');
    f.vault.afterInstall = () => { f.vault.afterInstall = undefined; f.disk.failNext = 'before'; };
    await expect(f.engine.sync()).rejects.toThrow(); expect(f.vault.text('note.md')).toBe('FIRST');
    await f.drive.externalEdit(id, 'LATEST'); f.advance();
    const restarted = await f.restart(); await restarted.engine.sync();
    expect(f.vault.text('note.md')).toBe('LATEST'); expect(f.drive.text(id)).toBe('LATEST');
    expect(restarted.store.count('conflict:')).toBe(0); expect(f.drive.count('upload')).toBe(0);
  });

  it('queues an explicit full check behind an ordinary run without downgrading its scope', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync();
    await (await f.restart()).engine.sync();
    const current = await f.restart(); const mtime = f.vault.files.get('note.md')!.mtime;
    f.vault.set('note.md', 'MINE', mtime); const held = gate(); let once = true;
    f.drive.beforeRequest = async request => { if (once && request.operation === 'changes') { once = false; held.entered(); await held.wait; } };
    const ordinary = current.engine.sync(); await held.reached;
    const explicit = current.engine.sync({ fullCheck: true }); held.release(); await ordinary; await explicit;
    expect(f.drive.text(id)).toBe('MINE');
  });

  it('detaches a cancelled queued full check without cancelling its ordinary owner', async () => {
    const f = await fixture(); const held = gate(); let once = true;
    f.drive.beforeRequest = async request => { if (once && request.operation === 'list') { once = false; held.entered(); await held.wait; } };
    const owner = f.engine.sync(); await held.reached;
    const controller = new AbortController(); const joined = f.engine.sync({ fullCheck: true, signal: controller.signal });
    controller.abort(); await expect(joined).rejects.toThrow('cancelled'); held.release(); await owner;
    expect(f.drive.count('list')).toBe(1);
  });

  it('repairs an explicitly rejected checkpoint without resetting it on an ordinary failure', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync();
    const cursor = f.disk.records.get('cursor') as string; f.drive.rejectedTokens.add(cursor);
    await expect(f.engine.sync()).rejects.toThrow('token');
    expect(f.disk.records.get('cursor')).toBe(cursor);
    await f.drive.externalEdit(id, 'LATEST');
    await f.engine.sync({ fullCheck: true }); expect(f.vault.text('note.md')).toBe('LATEST');
  });

  it('reuses a successfully persisted listing page after its storage acknowledgement is lost', async () => {
    const f = await fixture(); f.drive.pageSize = 1; await f.drive.file('a.md', 'a'); await f.drive.file('b.md', 'b');
    let once = true;
    f.drive.afterRequest = async request => { if (once && request.operation === 'list') { once = false; f.disk.failNext = 'after'; } };
    await expect(f.engine.sync()).rejects.toThrow();
    await (await f.restart()).engine.sync();
    expect(f.drive.requests.filter(r => r.operation === 'list' && !r.pageToken)).toHaveLength(1);
    expect(f.vault.text('a.md')).toBe('a'); expect(f.vault.text('b.md')).toBe('b');
  });


  it('checks current ancestor names before writing a queued projection', async () => {
    const f = await fixture(); const folder = f.drive.folder('before'); const id = await f.drive.file('note.md', 'DATA', folder);
    let renamed = false;
    f.drive.beforeRequest = async request => {
      if (!renamed && request.operation === 'get' && request.id === id && f.engine.snapshot().phase === 'transferring') {
        renamed = true; f.drive.move(folder, f.drive.rootId, 'after');
      }
    };
    await f.engine.sync();
    expect(f.vault.text('before/note.md')).toBeUndefined(); expect(f.drive.count('download', id)).toBe(0);
  });


  it.each([true, false])('surfaces an omitted tracked identity during full rebuild without deleting device data (access loss=%s)', async accessLoss => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync();
    f.drive.remove(id, accessLoss); const result = await f.engine.sync({ fullCheck: true });
    expect(result.phase).toBe('blocked'); expect(f.vault.text('note.md')).toBe('BASE');
    expect(f.store.get<{ unavailable: boolean }>(`remote:${id}`)?.unavailable).toBe(true);
    expect(f.store.get('conflict:note.md')).toBeDefined(); await f.engine.sync();
    expect(f.store.get('conflict:note.md')).toBeDefined();
  });

  it('pauses a queued transfer behind failed namespace rediscovery and resumes it without a permanent conflict', async () => {
    const f = await fixture(); const id = await f.drive.file('a.md', 'A'); f.drive.failNext('download', id); await f.engine.sync();
    await f.drive.file('b.md', 'B'); f.drive.failNext('list', f.drive.rootId); f.advance(); await f.engine.sync();
    expect(f.store.count('conflict:')).toBe(0);
    f.advance(2000); await (await f.restart()).engine.sync();
    expect(f.vault.text('a.md')).toBe('A'); expect(f.vault.text('b.md')).toBe('B');
    expect(f.drive.count('download', id)).toBe(2);
  });


  it.each(['provider', 'checkpoint'] as const)('resumes a multi-page change feed after a %s failure without skipping or replaying its saved page', async failure => {
    const f = await fixture(); const a = await f.drive.file('a.md', 'A'); const b = await f.drive.file('b.md', 'B'); await f.engine.sync();
    const initial = f.disk.records.get('cursor') as string; const next = `c:${Number(initial.slice(2)) + 1}`;
    f.drive.pageSize = 1; await f.drive.externalEdit(a, 'NEW A'); await f.drive.externalEdit(b, 'NEW B');
    let once = true;
    f.drive.beforeRequest = async request => {
      if (failure === 'provider' && once && request.operation === 'changes' && request.pageToken === next) { once = false; throw new Error('page unavailable'); }
    };
    f.drive.afterRequest = async request => {
      if (failure === 'checkpoint' && once && request.operation === 'changes') { once = false; f.disk.failNext = 'after'; }
    };
    await expect(f.engine.sync()).rejects.toThrow();
    expect(f.disk.records.get('cursor')).toBe(next);
    const calls = f.drive.requests.filter(request => request.operation === 'changes' && request.pageToken === initial).length;
    const restarted = await f.restart(); await restarted.engine.sync();
    expect(f.vault.text('a.md')).toBe('NEW A'); expect(f.vault.text('b.md')).toBe('NEW B');
    expect(f.drive.requests.filter(request => request.operation === 'changes' && request.pageToken === initial)).toHaveLength(calls);
  });

  it('invalidates staged old listing metadata when a content event arrives before discovery resumes', async () => {
    const f = await fixture({ notesOnly: true }); const a = await f.drive.file('a.bin', 'OLD'); await f.drive.file('b.bin', 'B'); await f.engine.sync();
    f.drive.pageSize = 1; let once = true;
    f.drive.beforeRequest = async request => {
      if (once && request.operation === 'list' && request.pageToken) { once = false; throw new Error('page unavailable'); }
    };
    await f.engine.sync({ fullCheck: true }); await f.drive.externalEdit(a, 'LATEST'); f.advance();
    const restarted = await f.restart(); await restarted.engine.sync();
    expect(restarted.store.get<{ file: { contentId: string } }>(`remote:${a}`)?.file.contentId).toBe(f.drive.files.get(a)?.contentId);
    expect(f.drive.count('download')).toBe(0);
  });

  it('retires membership uncertainty after positive verification without deleting the device copy', async () => {
    const f = await fixture(); const id = await f.drive.file('note.md', 'BASE'); await f.engine.sync();
    f.drive.remove(id, true); await f.engine.sync({ fullCheck: true });
    f.drive.inaccessible.delete(id); await f.engine.sync({ fullCheck: true });
    expect(f.store.get('conflict:note.md')).toBeUndefined(); expect(f.vault.text('note.md')).toBe('BASE');
  });


  it('invalidates saved pages when a removed ID has not yet become a completed observation', async () => {
    const f = await fixture(); f.drive.pageSize = 1;
    const a = await f.drive.file('a.md', 'A'); await f.drive.file('b.md', 'B'); let once = true;
    f.drive.beforeRequest = async request => {
      if (once && request.operation === 'list' && request.pageToken) { once = false; throw new Error('page unavailable'); }
    };
    await f.engine.sync(); expect(f.store.get(`remote:${a}`)).toBeUndefined();
    f.drive.remove(a); f.advance(); const restarted = await f.restart(); await restarted.engine.sync();
    expect(f.vault.text('b.md')).toBe('B'); expect(f.vault.text('a.md')).toBeUndefined();
    expect(f.drive.requests.filter(request => request.operation === 'list' && !request.pageToken)).toHaveLength(2);
  });


  it('invalidates saved source pages when a staged identity moves into an already-known folder', async () => {
    const f = await fixture(); f.drive.pageSize = 1;
    const source = f.drive.folder('one'); const target = f.drive.folder('two');
    const a = await f.drive.file('a.md', 'A', source); await f.drive.file('b.md', 'B', source); let once = true;
    f.drive.beforeRequest = async request => {
      if (once && request.operation === 'list' && request.id === source && request.pageToken) { once = false; throw new Error('page unavailable'); }
    };
    await f.engine.sync(); f.drive.move(a, target); f.advance(); await (await f.restart()).engine.sync();
    expect(f.vault.text('one/b.md')).toBe('B'); expect(f.vault.text('two/a.md')).toBe('A');
    expect(f.vault.text('one/a.md')).toBeUndefined();
  });


  it('preserves an existing local file when Drive projects descendants beneath it', async () => {
    const f = await fixture(); f.vault.set('folder', 'LOCAL FILE'); const folder = f.drive.folder('folder');
    await f.drive.file('note.md', 'REMOTE', folder); await f.engine.sync();
    expect(f.vault.text('folder')).toBe('LOCAL FILE'); expect(f.vault.text('folder/note.md')).toBeUndefined();
    expect(f.store.count('conflict:')).toBeGreaterThan(0);
  });

  it('preserves local descendants when Drive projects a file at their directory path', async () => {
    const f = await fixture(); f.vault.set('folder/local.md', 'LOCAL'); await f.drive.file('folder', 'REMOTE'); await f.engine.sync();
    expect(f.vault.text('folder')).toBeUndefined(); expect(f.vault.text('folder/local.md')).toBe('LOCAL');
    expect(f.store.count('conflict:')).toBeGreaterThan(0);
  });

  it('uses actual byte fingerprints, including binary files', async () => {
    expect(await fingerprint(encode('hello'))).toBe(await fingerprint(encode('hello')));
    const f = await fixture(); await f.drive.file('binary.bin', new Uint8Array([0, 255, 128])); await f.engine.sync();
    expect(f.vault.files.get('binary.bin')?.bytes).toEqual(new Uint8Array([0, 255, 128]));
  });
});
