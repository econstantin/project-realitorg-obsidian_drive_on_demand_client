import { describe, it, expect, vi } from 'vitest';
import { PullManager } from './pull-manager';
import { MirrorIndex, type MirrorEntry } from '../mirror/mirror-index';
import { SelectiveSyncState } from './selective-sync-state';
import { DriveClient } from '../drive/drive-client';
import type { VaultOps } from '../mirror/tree-mirror';
import type { PersistAdapter } from '../auth/token-store';
import type { HttpFn, HttpResponse } from '../http';
import { hashContent } from '../util/content-hash';
import { md5 } from '../util/md5';
import { PathLocks } from '../util/path-locks';

function ad() { const raw: Record<string, unknown> = {}; const a: PersistAdapter = { async load() { return raw; }, async save(d) { Object.keys(raw).forEach((k) => delete raw[k]); Object.assign(raw, d); } }; return a; }
function driveObj() {
  const http = vi.fn<HttpFn>(async () => ({ status: 200, text: '{}', json: <T>() => ({}) as T }));
  return new DriveClient(http, async () => 'AT');
}
function vaultObj(local: string) {
  const writes: Array<{ path: string; content: string }> = [];
  const vault: VaultOps = { exists: async () => true, createFolder: async () => {}, createStub: async () => {}, writeText: async (p, d) => { writes.push({ path: p, content: d }); }, writeBinary: async () => {}, readText: async () => local, readBinary: async () => new ArrayBuffer(0), remove: async () => {}, isEmptyFolder: () => false, rename: async () => {}, listChildren: () => [] };
  return { vault, writes };
}
const ENTRY = (o: Partial<MirrorEntry> = {}): MirrorEntry => ({ driveId: 'D', mimeType: 'text/markdown', isFolder: false, hydrated: true, pinned: true, ...o });

describe('PullManager binding safety', () => {
  it.each([false, true])('abandons a download if its path is rebound to another Drive item (binary=%s)', async (binary) => {
    const path = binary ? 'file.png' : 'n.md';
    const bin = (s: string) => new TextEncoder().encode(s).buffer;
    const index = new MirrorIndex(ad()); await index.load();
    const state = new SelectiveSyncState(ad()); await state.load();
    const old = ENTRY({ driveId: 'OLD_SHARED_ID', mimeType: binary ? 'image/png' : 'text/plain',
      headRevisionId: 'r1', syncedHash: hashContent('old base'), md5Checksum: md5(bin('old base')) });
    const current = ENTRY({ driveId: 'NEW_PRIVATE_ID', mimeType: old.mimeType,
      headRevisionId: 'new-r1', syncedHash: hashContent('private content'), md5Checksum: md5(bin('private content')) });
    await index.set(path, old); await state.setFileSynced(path, true);
    let content = 'old base';
    const { vault, writes } = vaultObj(content);
    vi.spyOn(vault, 'readText').mockImplementation(async () => content);
    vi.spyOn(vault, 'readBinary').mockImplementation(async () => bin(content));
    const binaryWrite = vi.spyOn(vault, 'writeBinary');
    const drive = driveObj();
    vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r2', md5Checksum: md5(bin('old remote')) });
    const rebind = async () => { content = 'private content'; await index.set(path, current); return 'old remote'; };
    vi.spyOn(drive, 'readText').mockImplementation(rebind);
    vi.spyOn(drive, 'readBinary').mockImplementation(async () => bin(await rebind()));
    const textUpdate = vi.spyOn(drive, 'updateText');
    const binaryUpdate = vi.spyOn(drive, 'updateBinary');
    const result = await new PullManager({ index, state, vault, drive }).refreshFile(path);
    expect(content).toBe('private content');
    expect(writes).toEqual([]);
    expect(binaryWrite).not.toHaveBeenCalled();
    expect(textUpdate).not.toHaveBeenCalled();
    expect(binaryUpdate).not.toHaveBeenCalled();
    expect(index.get(path)).toEqual(current);
    expect(result).toBe('not-synced');
  });
});

describe('PullManager.refreshFile', () => {
  it.each([
    { name: 'matching revision', hint: { fileId: 'D', headRevisionId: 'r1' }, reads: 0 },
    { name: 'matching checksum and revision', hint: { fileId: 'D', headRevisionId: 'r1', md5Checksum: 'base' }, reads: 0 },
    { name: 'changed revision with matching checksum', hint: { fileId: 'D', headRevisionId: 'r2', md5Checksum: 'base' }, reads: 1 },
    { name: 'missing revision', hint: { fileId: 'D', md5Checksum: 'base' }, reads: 1 },
    { name: 'contradictory checksum', hint: { fileId: 'D', headRevisionId: 'r1', md5Checksum: 'other' }, reads: 1 },
    { name: 'different file identity', hint: { fileId: 'OTHER', headRevisionId: 'r1' }, reads: 1 },
    { name: 'missing baseline', hint: { fileId: 'D', headRevisionId: 'r1' }, entry: { headRevisionId: undefined }, reads: 1 },
    { name: 'unfinished hydration', hint: { fileId: 'D', headRevisionId: 'r1' }, entry: { hydrated: false }, reads: 1 },
  ])('uses feed content markers conservatively for $name', async ({ hint, entry, reads }) => {
    const index = new MirrorIndex(ad()); await index.load();
    const baseline = ENTRY({ headRevisionId: 'r1', md5Checksum: 'base', syncedHash: hashContent('base'), ...entry });
    await index.set('n.md', baseline);
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);
    const { vault, writes } = vaultObj('unsent local edit');
    const drive = driveObj();
    const revision = vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: baseline.headRevisionId });
    const download = vi.spyOn(drive, 'readText');
    expect(await new PullManager({ index, state, vault, drive }).refreshFile('n.md', undefined, hint)).toBe('up-to-date');
    expect(revision).toHaveBeenCalledTimes(reads);
    expect(download).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    expect(index.get('n.md')).toEqual(baseline);
  });

  it('rechecks a feed hint against the baseline after waiting for a local push', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('n.md', ENTRY({ headRevisionId: 'r1', syncedHash: hashContent('base') }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);
    const locks = new PathLocks();
    let release!: () => void;
    const push = locks.run('n.md', async () => {
      await new Promise<void>(resolve => { release = resolve; });
      await index.setRevision('n.md', 'r2');
    });
    const drive = driveObj();
    const revision = vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r3' });
    vi.spyOn(drive, 'readText').mockResolvedValue('latest remote');
    const { vault, writes } = vaultObj('base');
    const pull = new PullManager({ index, state, vault, drive, locks }).refreshFile('n.md', undefined, { fileId: 'D', headRevisionId: 'r1' });
    await Promise.resolve();
    expect(revision).not.toHaveBeenCalled();
    release(); await push;
    expect(await pull).toBe('pulled');
    expect(revision).toHaveBeenCalledOnce();
    expect(writes).toEqual([{ path: 'n.md', content: 'latest remote' }]);
    expect(index.get('n.md')).toMatchObject({ headRevisionId: 'r3', syncedHash: hashContent('latest remote') });
  });

  it('verifies a changed binary revision with identical content before updating its baseline', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('img.png', ENTRY({ mimeType: 'image/png', headRevisionId: 'r1', md5Checksum: 'same-content' }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('img.png', true);
    const drive = driveObj();
    const revision = vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r3', md5Checksum: 'same-content' });
    const download = vi.spyOn(drive, 'readBinary');
    const { vault } = vaultObj('');
    const write = vi.spyOn(vault, 'writeBinary');
    const pull = new PullManager({ index, state, vault, drive });
    expect(await pull.refreshFile('img.png', undefined, { fileId: 'D', headRevisionId: 'r2', md5Checksum: 'same-content' })).toBe('up-to-date');
    expect(revision).toHaveBeenCalledOnce();
    expect(download).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(index.get('img.png')).toMatchObject({ headRevisionId: 'r3', md5Checksum: 'same-content' });
  });

  it.each([false, true])('preserves edits made during a remote download (binary=%s)', async (binary) => {
    const path = binary ? 'img.png' : 'n.md';
    const bin = (s: string) => new TextEncoder().encode(s).buffer;
    const index = new MirrorIndex(ad()); await index.load();
    await index.set(path, ENTRY({ headRevisionId: 'r1', syncedHash: hashContent('base'),
      mimeType: binary ? 'image/png' : 'text/markdown', md5Checksum: md5(bin('base')) }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced(path, true);
    let local = 'base';
    const { vault, writes } = vaultObj('base');
    vi.spyOn(vault, 'readText').mockImplementation(async () => local);
    vi.spyOn(vault, 'readBinary').mockImplementation(async () => bin(local));
    const binaryWrites = vi.spyOn(vault, 'writeBinary');
    const drive = driveObj();
    vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r2', md5Checksum: md5(bin('remote')) });
    vi.spyOn(drive, 'readText').mockImplementation(async () => { local = 'new local edit'; return 'remote'; });
    vi.spyOn(drive, 'readBinary').mockImplementation(async () => { local = 'new local edit'; return bin('remote'); });
    const textPush = vi.spyOn(drive, 'updateText').mockResolvedValue('r3');
    const binaryPush = vi.spyOn(drive, 'updateBinary').mockResolvedValue({ headRevisionId: 'r3' });
    const pm = new PullManager({ index, state, vault, drive, now: () => 'L' });
    expect(await pm.refreshFile(path)).toBe('conflict');
    expect(local).toBe('new local edit');
    if (binary) {
      expect(binaryWrites).toHaveBeenCalledTimes(1);
      expect(binaryWrites).toHaveBeenCalledWith('img (conflit L).png', bin('remote'));
      expect(binaryPush).toHaveBeenCalledWith('D', bin('new local edit'), 'image/png');
    } else {
      expect(writes).toEqual([{ path: 'n (conflit L).md', content: 'remote' }]);
      expect(textPush).toHaveBeenCalledWith('D', 'new local edit');
    }
  });

  async function edited(remoteContent: string, over: Record<string, unknown> = {}) {
    const index = new MirrorIndex(ad()); await index.load(); await index.set('n.md', ENTRY({ headRevisionId: 'r1', syncedHash: hashContent('base') }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);
    const drive = driveObj();
    const getRevision = vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r2' });
    vi.spyOn(drive, 'readText').mockResolvedValue(remoteContent);
    const updateText = vi.spyOn(drive, 'updateText').mockResolvedValue('r3');
    const { vault, writes } = vaultObj('edit local');
    const pm = new PullManager({ vault, drive, index, state, now: () => 'L', ...over });
    return { pm, index, writes, updateText, getRevision, drive };
  }

  it('local changes waiting to be pushed → no refresh (the push takes care of it)', async () => {
    const { pm, writes, getRevision } = await edited('autre', { hasLocalPending: () => true });
    expect(await pm.refreshFile('n.md')).toBe('deferred');
    expect(getRevision).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('revision changed but remote content unchanged → no conflict, open file not rewritten', async () => {
    const { pm, index, writes, updateText } = await edited('base');
    expect(await pm.refreshFile('n.md')).toBe('up-to-date');
    expect(writes).toEqual([]);
    expect(updateText).not.toHaveBeenCalled();
    expect(index.get('n.md')?.headRevisionId).toBe('r2');
  });

  it('remote identical to local (our own push) → no conflict, nothing rewritten', async () => {
    const { pm, index, writes } = await edited('edit local');
    expect(await pm.refreshFile('n.md')).toBe('up-to-date');
    expect(writes).toEqual([]);
    expect(index.get('n.md')?.syncedHash).toBe(hashContent('edit local'));
  });

  it('shared lock: a refresh waits for the ongoing push of the same file', async () => {
    const locks = new PathLocks();
    const order: string[] = [];
    let release!: () => void;
    const pushing = locks.run('n.md', () => new Promise<void>((r) => { release = () => { order.push('push'); r(); }; }));
    const { pm } = await edited('base', { locks });
    const refreshing = pm.refreshFile('n.md').then(() => order.push('pull'));
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual([]);
    release();
    await Promise.all([pushing, refreshing]);
    expect(order).toEqual(['push', 'pull']);
  });

  it('up-to-date if the remote revision is identical', async () => {
    const index = new MirrorIndex(ad()); await index.load(); await index.set('n.md', ENTRY({ headRevisionId: 'r1' }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);
    const drive = driveObj(); vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r1' });
    const { vault } = vaultObj('local');
    expect(await new PullManager({ vault, drive, index, state }).refreshFile('n.md')).toBe('up-to-date');
  });

  it('pulled if remote changed and local intact', async () => {
    const index = new MirrorIndex(ad()); await index.load(); await index.set('n.md', ENTRY({ headRevisionId: 'r1', syncedHash: hashContent('local') }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);
    const drive = driveObj();
    vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r2' });
    vi.spyOn(drive, 'readText').mockResolvedValue('depuis drive');
    const { vault, writes } = vaultObj('local');
    const pm = new PullManager({ vault, drive, index, state });
    expect(await pm.refreshFile('n.md')).toBe('pulled');
    expect(writes).toContainEqual({ path: 'n.md', content: 'depuis drive' });
    expect(index.get('n.md')?.headRevisionId).toBe('r2');
    expect(index.get('n.md')?.syncedHash).toBe(hashContent('depuis drive'));
  });

  it('conflict if remote AND local changed → conflict copy, keeps the local', async () => {
    const index = new MirrorIndex(ad()); await index.load(); await index.set('n.md', ENTRY({ headRevisionId: 'r1', syncedHash: hashContent('base') }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);
    const drive = driveObj();
    vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r2' });
    vi.spyOn(drive, 'readText').mockResolvedValue('version distante');
    const updateText = vi.spyOn(drive, 'updateText').mockResolvedValue('r3');
    const { vault, writes } = vaultObj('edit local'); // local != base → edited
    const conflicts: string[] = [];
    const pm = new PullManager({ vault, drive, index, state, now: () => 'L', onConflict: (_p, cp) => conflicts.push(cp) });
    expect(await pm.refreshFile('n.md')).toBe('conflict');
    expect(writes).toContainEqual({ path: 'n (conflit L).md', content: 'version distante' });
    expect(conflicts).toEqual(['n (conflit L).md']);
    // the local file is NOT overwritten (no write to 'n.md')
    expect(writes.some((w) => w.path === 'n.md')).toBe(false);
    expect(writes).toHaveLength(1);
    // the local is pushed to Drive (last-write-wins), the remote stays in the conflict copy
    expect(updateText).toHaveBeenCalledWith('D', 'edit local');
    // new baseline = local, revision from the push adopted
    expect(index.get('n.md')?.headRevisionId).toBe('r3');
    expect(index.get('n.md')?.syncedHash).toBe(hashContent('edit local'));
  });

  it('refreshAllSynced counts pulled and up-to-date', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('a.md', ENTRY({ driveId: 'DA', headRevisionId: 'r1', syncedHash: hashContent('same') }));
    await index.set('b.md', ENTRY({ driveId: 'DB', headRevisionId: 'r1', syncedHash: hashContent('same') }));
    const state = new SelectiveSyncState(ad()); await state.load();
    await state.setFileSynced('a.md', true); await state.setFileSynced('b.md', true);
    const drive = driveObj();
    vi.spyOn(drive, 'getRevision').mockImplementation(async (id: string) => (id === 'DB' ? { headRevisionId: 'r2' } : { headRevisionId: 'r1' }));
    vi.spyOn(drive, 'readText').mockResolvedValue('depuis drive');
    const { vault } = vaultObj('same'); // local == baseline → intact → b clean pull
    const pm = new PullManager({ vault, drive, index, state });
    const r = await pm.refreshAllSynced();
    expect(r).toEqual({ pulled: 1, conflicts: 0, failed: 0 }); // a up-to-date (r1==r1), b pulled (r2!=r1, local intact)
  });

  it('refreshAllSynced: connection lost → stops (thrown) and resumes skipping what is done; a Drive error is reported, not thrown', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    for (const p of ['a.md', 'b.md', 'c.md']) await index.set(p, ENTRY({ driveId: p, headRevisionId: 'r1', syncedHash: hashContent('same') }));
    const state = new SelectiveSyncState(ad()); await state.load();
    for (const p of ['a.md', 'b.md', 'c.md']) await state.setFileSynced(p, true);
    const drive = driveObj();
    let asleep = true;
    const getRevision = vi.spyOn(drive, 'getRevision').mockImplementation(async (id: string) => {
      if (id === 'b.md' && asleep) throw new Error('Load failed');
      if (id === 'c.md') throw new Error('Drive getRevision 500: x');
      return { headRevisionId: 'r1' };
    });
    const { vault } = vaultObj('same');
    const pm = new PullManager({ vault, drive, index, state });
    const done = new Set<string>();
    const issues: string[] = [];
    const opts = { skip: done, onDone: (p: string) => done.add(p), onIssue: (p: string) => issues.push(p) };
    await expect(pm.refreshAllSynced(opts)).rejects.toThrow('Load failed');
    expect([...done]).toEqual(['a.md']);
    asleep = false;
    getRevision.mockClear();
    const r = await pm.refreshAllSynced(opts);
    expect(getRevision.mock.calls.map((c) => c[0])).toEqual(['b.md', 'c.md']);
    expect(r.failed).toBe(1);
    expect(issues).toEqual(['c.md']);
  });

  it('refreshFile re-downloads a binary file via readBinary (never readText)', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('img.png', ENTRY({ mimeType: 'image/png', headRevisionId: 'r1' }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('img.png', true);
    const drive = driveObj();
    vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r2' });
    const buf = new Uint8Array([9, 9]).buffer;
    vi.spyOn(drive, 'readBinary').mockResolvedValue(buf);
    const { vault } = vaultObj('n importe quoi');
    const readTextSpy = vi.spyOn(vault, 'readText');
    const writeBinarySpy = vi.spyOn(vault, 'writeBinary');
    const pm = new PullManager({ vault, drive, index, state });
    expect(await pm.refreshFile('img.png')).toBe('pulled');
    expect(readTextSpy).not.toHaveBeenCalled();
    expect(writeBinarySpy).toHaveBeenCalledWith('img.png', buf);
    expect(index.get('img.png')?.headRevisionId).toBe('r2');
  });

  it('refreshFile never re-downloads/compares a native Google link note', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('Doc.md', ENTRY({ mimeType: 'application/vnd.google-apps.document', headRevisionId: 'r1' }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('Doc.md', true);
    const drive = driveObj();
    const getRevisionSpy = vi.spyOn(drive, 'getRevision');
    const pm = new PullManager({ vault: vaultObj('x').vault, drive, index, state });
    expect(await pm.refreshFile('Doc.md')).toBe('up-to-date');
    expect(getRevisionSpy).not.toHaveBeenCalled();
  });

  it('error during refresh: the indicator does not stay on spinner', async () => {
    const statuses: string[] = [];
    const { pm, drive } = await edited('distant', { onStatus: (k: string) => statuses.push(k) });
    vi.spyOn(drive, 'readText').mockRejectedValue(new Error('Drive readText 500'));
    await expect(pm.refreshFile('n.md')).rejects.toThrow('500');
    expect(statuses).toEqual(['busy', 'ok']);
  });

  it('binary modified on both sides: conflict copy, the local version is pushed', async () => {
    const bin = (str: string) => new TextEncoder().encode(str).buffer;
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('img.png', ENTRY({ mimeType: 'image/png', headRevisionId: 'r1', md5Checksum: md5(bin('base')) }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('img.png', true);
    const drive = driveObj();
    vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r2', md5Checksum: md5(bin('drive')) });
    vi.spyOn(drive, 'readBinary').mockResolvedValue(bin('drive'));
    const updateBinary = vi.spyOn(drive, 'updateBinary').mockResolvedValue({ headRevisionId: 'r3' });
    const binWrites: string[] = [];
    const { vault } = vaultObj('');
    const v = { ...vault, readBinary: async () => bin('local'), writeBinary: async (p: string) => { binWrites.push(p); } };
    const pm = new PullManager({ vault: v, drive, index, state, now: () => 'L' });
    expect(await pm.refreshFile('img.png')).toBe('conflict');
    expect(binWrites).toEqual(['img (conflit L).png']);
    expect(updateBinary).toHaveBeenCalledWith('D', bin('local'), 'image/png');
    expect(index.get('img.png')?.md5Checksum).toBe(md5(bin('local')));
  });

  it('binary modified on the drive only: replaced by the drive version', async () => {
    const bin = (str: string) => new TextEncoder().encode(str).buffer;
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('img.png', ENTRY({ mimeType: 'image/png', headRevisionId: 'r1', md5Checksum: md5(bin('base')) }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('img.png', true);
    const drive = driveObj();
    vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r2', md5Checksum: md5(bin('drive')) });
    vi.spyOn(drive, 'readBinary').mockResolvedValue(bin('drive'));
    const updateBinary = vi.spyOn(drive, 'updateBinary');
    const binWrites: string[] = [];
    const { vault } = vaultObj('');
    const v = { ...vault, readBinary: async () => bin('base'), writeBinary: async (p: string) => { binWrites.push(p); } };
    const pm = new PullManager({ vault: v, drive, index, state });
    expect(await pm.refreshFile('img.png')).toBe('pulled');
    expect(binWrites).toEqual(['img.png']);
    expect(updateBinary).not.toHaveBeenCalled();
    expect(index.get('img.png')?.md5Checksum).toBe(md5(bin('drive')));
  });
});
