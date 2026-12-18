import { describe, it, expect, vi } from 'vitest';
import { PushManager, type PushManagerOptions } from './push-manager';
import { MirrorIndex, type MirrorEntry } from '../mirror/mirror-index';
import { SelectiveSyncState } from './selective-sync-state';
import { DriveClient } from '../drive/drive-client';
import type { VaultOps } from '../mirror/tree-mirror';
import type { PersistAdapter } from '../auth/token-store';
import type { HttpFn, HttpResponse } from '../http';
import { hashContent } from '../util/content-hash';
import { md5 } from '../util/md5';

function ad() {
  const raw: Record<string, unknown> = {};
  const a: PersistAdapter = { async load() { return raw; }, async save(d) { Object.keys(raw).forEach((k) => delete raw[k]); Object.assign(raw, d); } };
  return a;
}
function vaultReturning(content: string): VaultOps {
  return { exists: async () => true, createFolder: async () => {}, createStub: async () => {}, writeText: async () => {}, writeBinary: async () => {}, readText: async () => content, readBinary: async () => new ArrayBuffer(0), remove: async () => {}, isEmptyFolder: () => false, rename: async () => {}, listChildren: () => [] };
}
function driveSpy() {
  const http = vi.fn<HttpFn>(async () => ({ status: 200, text: '{}', json: <T>() => ({}) as T }));
  const drive = new DriveClient(http, async () => 'AT');

  // Track updateText calls while preserving ability to mock with mockResolvedValue
  const updateTextSpy = vi.spyOn(drive, 'updateText');
  let calls: Array<{ id: string; content: string }> = [];

  // Set initial implementation that just returns undefined
  updateTextSpy.mockImplementation(async (id, content) => { calls.push({ id, content }); return 'r'; });

  // Wrap the mock so that even after mockResolvedValue, calls are tracked
  const originalMockResolvedValue = updateTextSpy.mockResolvedValue.bind(updateTextSpy);
  updateTextSpy.mockResolvedValue = (value: string | undefined) => {
    const result = originalMockResolvedValue(value);
    // After mockResolvedValue, re-wrap to track calls
    updateTextSpy.mockImplementation(async (id, content) => {
      calls.push({ id, content });
      return value;
    });
    return result;
  };

  vi.spyOn(drive, 'getRevision').mockResolvedValue({});
  return { drive, calls };
}
const ENTRY = (over: Partial<MirrorEntry> = {}): MirrorEntry => ({ driveId: 'D', mimeType: 'text/markdown', isFolder: false, hydrated: true, pinned: true, ...over });

describe('PushManager', () => {
  it('remote revision changed but content = base → push without conflict copy', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('n.md', ENTRY({ syncedHash: hashContent('base'), headRevisionId: 'r1' }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);
    const { drive, calls } = driveSpy();
    vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r2' });
    vi.spyOn(drive, 'readText').mockResolvedValue('base');
    const conflicts: string[] = [];
    const pm = new PushManager({ vault: vaultReturning('nouveau'), drive, index, state, onConflict: (_p, cp) => conflicts.push(cp) });
    await pm.flush('n.md');
    expect(conflicts).toEqual([]);
    expect(calls).toEqual([{ id: 'D', content: 'nouveau' }]);
  });

  it('flushDebounced: pushes right away what is waiting on the delay, only once', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('n.md', ENTRY({ syncedHash: hashContent('ancien') }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);
    const { drive, calls } = driveSpy();
    const pm = new PushManager({ vault: vaultReturning('nouveau'), drive, index, state, debounceMs: 60_000 });
    pm.onModify('n.md');
    await pm.flushDebounced();
    expect(calls).toEqual([{ id: 'D', content: 'nouveau' }]);
    await pm.flushDebounced();
    expect(calls).toHaveLength(1);
  });

  it('push after debounce if content changed', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('n.md', ENTRY({ syncedHash: hashContent('ancien') }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);
    const { drive, calls } = driveSpy();
    const pm = new PushManager({ vault: vaultReturning('nouveau'), drive, index, state, debounceMs: 0 });
    pm.onModify('n.md');
    await new Promise((r) => setTimeout(r, 5));
    expect(calls).toEqual([{ id: 'D', content: 'nouveau' }]);
    expect(index.get('n.md')?.syncedHash).toBe(hashContent('nouveau'));
  });

  it('does NOT push if content unchanged (hydration write)', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('n.md', ENTRY({ syncedHash: hashContent('meme') }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);
    const { drive, calls } = driveSpy();
    const pm = new PushManager({ vault: vaultReturning('meme'), drive, index, state, debounceMs: 0 });
    pm.onModify('n.md');
    await new Promise((r) => setTimeout(r, 5));
    expect(calls).toEqual([]);
  });

  it('does NOT push a non-synced file', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    const state = new SelectiveSyncState(ad()); await state.load();
    const { drive, calls } = driveSpy();
    const pm = new PushManager({ vault: vaultReturning('x'), drive, index, state, debounceMs: 0 });
    pm.onModify('autre.md');
    await new Promise((r) => setTimeout(r, 5));
    expect(calls).toEqual([]);
  });

  it('surfaces a push error via onError (no unhandled rejection)', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('n.md', ENTRY({ syncedHash: hashContent('old') }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);
    const { drive } = driveSpy();
    vi.spyOn(drive, 'updateText').mockRejectedValue(new Error('reseau'));
    const errors: Array<{ path: string; err: unknown }> = [];
    const pm = new PushManager({ vault: vaultReturning('nouveau'), drive, index, state, debounceMs: 0, onError: (path, err) => errors.push({ path, err }) });
    pm.onModify('n.md');
    await new Promise((r) => setTimeout(r, 10));
    expect(errors.length).toBe(1);
    expect(errors[0].path).toBe('n.md');
  });

  it('coalesces rapid modifications into a single push', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('n.md', ENTRY({ syncedHash: hashContent('v0') }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);
    const { drive, calls } = driveSpy();
    let stored: (() => void) | null = null;
    const setT: PushManagerOptions['setTimeoutFn'] = ((fn) => { stored = fn; return 1; });
    const clearT: PushManagerOptions['clearTimeoutFn'] = (() => { stored = null; });
    const pm = new PushManager({ vault: vaultReturning('v2'), drive, index, state, debounceMs: 1000, setTimeoutFn: setT, clearTimeoutFn: clearT });
    pm.onModify('n.md');
    pm.onModify('n.md');
    stored!();
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.length).toBe(1);
    expect(calls[0].content).toBe('v2');
  });

  it('on push, if the remote revision changed → conflict copy + local push', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('n.md', ENTRY({ syncedHash: hashContent('base'), headRevisionId: 'r1' }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);

    const conflictWrites: Array<{ path: string; content: string }> = [];
    const vault: VaultOps = {
      exists: async () => true, createFolder: async () => {}, createStub: async () => {},
      writeText: async (p, d) => { conflictWrites.push({ path: p, content: d }); },
      writeBinary: async () => {}, readText: async () => 'edit local', readBinary: async () => new ArrayBuffer(0), remove: async () => {},
      isEmptyFolder: () => false, rename: async () => {}, listChildren: () => [],
    };
    const { drive, calls } = driveSpy();
    vi.spyOn(drive, 'getRevision').mockResolvedValue({ headRevisionId: 'r2' }); // remote moved
    vi.spyOn(drive, 'readText').mockResolvedValue('version distante');
    (drive.updateText as unknown as ReturnType<typeof vi.fn>).mockResolvedValue('r3');
    const conflicts: string[] = [];
    const pm = new PushManager({ vault, drive, index, state, debounceMs: 0, now: () => 'L', onConflict: (p, cp) => conflicts.push(cp) });

    pm.onModify('n.md');
    await new Promise((r) => setTimeout(r, 10));
    // conflict copy written with the remote content
    expect(conflictWrites).toContainEqual({ path: 'n (conflit L).md', content: 'version distante' });
    expect(conflicts).toEqual(['n (conflit L).md']);
    // local push anyway
    expect(calls).toEqual([{ id: 'D', content: 'edit local' }]);
    // revision updated
    expect(index.get('n.md')?.headRevisionId).toBe('r3');
  });

  it('push failure (offline) → added to the outbox; success → removed; flushPending retries', async () => {
    const { OutboxStore } = await import('./outbox');
    const outbox = new OutboxStore(ad()); await outbox.load();
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('n.md', ENTRY({ syncedHash: hashContent('vieux') }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('n.md', true);

    // 1) offline: updateText fails → added to the outbox
    const { drive } = driveSpy();
    vi.spyOn(drive, 'updateText').mockRejectedValue(new Error('net::ERR_INTERNET_DISCONNECTED'));
    const pm = new PushManager({ vault: vaultReturning('nouveau'), drive, index, state, outbox, debounceMs: 0, onError: () => {} });
    await pm.flush('n.md').catch(() => {});
    expect(outbox.all()).toEqual(['n.md']);

    // 2) back online: flushPending pushes again successfully → removed from the outbox
    (drive.updateText as unknown as ReturnType<typeof vi.fn>).mockReset();
    (drive.updateText as unknown as ReturnType<typeof vi.fn>).mockResolvedValue('r9');
    await pm.flushPending();
    expect(outbox.all()).toEqual([]);
    expect(index.get('n.md')?.syncedHash).toBe(hashContent('nouveau'));
  });

  it('flush never pushes a binary file (never a text read)', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('img.png', ENTRY({ mimeType: 'image/png', syncedHash: undefined }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('img.png', true);
    const { drive } = driveSpy();
    const vault = vaultReturning('should never be read');
    const readTextSpy = vi.spyOn(vault, 'readText');
    const pm = new PushManager({ vault, drive, index, state, debounceMs: 0 });
    await pm.flush('img.png');
    expect(readTextSpy).not.toHaveBeenCalled();
  });

  it('flush never pushes a native Google link note', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('Doc.md', ENTRY({ mimeType: 'application/vnd.google-apps.document' }));
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('Doc.md', true);
    const { drive } = driveSpy();
    const vault = vaultReturning('should never be read');
    const readTextSpy = vi.spyOn(vault, 'readText');
    const pm = new PushManager({ vault, drive, index, state, debounceMs: 0 });
    await pm.flush('Doc.md');
    expect(readTextSpy).not.toHaveBeenCalled();
  });

  it('pushDirty: pushes a local change without an event, never a non-downloaded or unchanged file', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('modifie.md', ENTRY({ driveId: 'M', syncedHash: hashContent('base') }));
    await index.set('inchange.md', ENTRY({ driveId: 'I', syncedHash: hashContent('nouveau') }));
    await index.set('stub.md', ENTRY({ driveId: 'S', hydrated: false }));
    const state = new SelectiveSyncState(ad()); await state.load();
    for (const p of ['modifie.md', 'inchange.md', 'stub.md']) await state.setFileSynced(p, true);
    const { drive, calls } = driveSpy();
    const pm = new PushManager({ vault: vaultReturning('nouveau'), drive, index, state });
    await pm.pushDirty();
    expect(calls).toEqual([{ id: 'M', content: 'nouveau' }]);
    expect(index.get('modifie.md')?.syncedHash).toBe(hashContent('nouveau'));
  });

  describe('binaries', () => {
    const bin = (str: string) => new TextEncoder().encode(str).buffer;
    async function setupBin(localBytes: string, remote: { headRevisionId?: string; md5Checksum?: string }) {
      const index = new MirrorIndex(ad()); await index.load();
      await index.set('doc.pdf', ENTRY({ mimeType: 'application/pdf', headRevisionId: 'r1', md5Checksum: md5(bin('base')) }));
      const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('doc.pdf', true);
      const writes: string[] = [];
      const vault = { ...vaultReturning(''), readBinary: async () => bin(localBytes), writeBinary: async (p: string) => { writes.push(p); } };
      const { drive } = driveSpy();
      vi.spyOn(drive, 'getRevision').mockResolvedValue(remote);
      const updateBinary = vi.spyOn(drive, 'updateBinary').mockResolvedValue({ headRevisionId: 'r9', md5Checksum: md5(bin(localBytes)) });
      vi.spyOn(drive, 'readBinary').mockResolvedValue(bin('drive'));
      const conflicts: string[] = [];
      const pm = new PushManager({ vault, drive, index, state, now: () => 'L', onConflict: (_p, cp) => conflicts.push(cp) });
      return { pm, index, state, vault, drive, updateBinary, writes, conflicts };
    }

    it('recovers an edited PDF after restart loses its debounce timer', async () => {
      const t = await setupBin('annotated', { headRevisionId: 'r1', md5Checksum: md5(bin('base')) });
      t.pm.onModify('doc.pdf');
      t.pm.dispose(); // A restart loses the in-memory debounce queue.
      const restarted = new PushManager({ vault: t.vault, drive: t.drive, index: t.index, state: t.state });
      await restarted.pushDirty();
      expect(t.updateBinary).toHaveBeenCalledWith('D', bin('annotated'), 'application/pdf');
      expect(t.index.get('doc.pdf')?.md5Checksum).toBe(md5(bin('annotated')));
      expect(t.index.get('doc.pdf')?.headRevisionId).toBe('r9');
    });

    it('startup binary recovery preserves a remote version when both sides changed', async () => {
      const t = await setupBin('annotated', { headRevisionId: 'r2', md5Checksum: md5(bin('drive')) });
      await t.pm.pushDirty();
      expect(t.conflicts).toEqual(['doc (conflit L).pdf']);
      expect(t.writes).toEqual(['doc (conflit L).pdf']);
      expect(t.updateBinary).toHaveBeenCalledWith('D', bin('annotated'), 'application/pdf');
    });

    it('failed startup recovery is persisted and retried from the outbox', async () => {
      const { OutboxStore } = await import('./outbox');
      const storage = ad();
      const outbox = new OutboxStore(storage); await outbox.load();
      const t = await setupBin('annotated', { headRevisionId: 'r1', md5Checksum: md5(bin('base')) });
      t.updateBinary.mockRejectedValueOnce(new Error('offline'));
      const pm = new PushManager({ vault: t.vault, drive: t.drive, index: t.index, state: t.state, outbox });
      await pm.pushDirty();
      expect(outbox.all()).toEqual(['doc.pdf']);
      const restored = new OutboxStore(storage); await restored.load();
      await new PushManager({ vault: t.vault, drive: t.drive, index: t.index, state: t.state, outbox: restored }).flushPending();
      expect(t.updateBinary).toHaveBeenCalledTimes(2);
      expect(restored.all()).toEqual([]);
    });

    it.each(['unchanged', 'unhydrated', 'missing baseline', 'native', 'pending', 'missing local file'])('startup recovery skips a binary that is %s', async (reason) => {
      const t = await setupBin(reason === 'unchanged' ? 'base' : 'annotated', { headRevisionId: 'r1' });
      const e = t.index.get('doc.pdf')!;
      if (reason === 'unhydrated') await t.index.set('doc.pdf', { ...e, hydrated: false });
      if (reason === 'missing baseline') await t.index.set('doc.pdf', { ...e, md5Checksum: undefined });
      if (reason === 'native') await t.index.set('doc.pdf', { ...e, mimeType: 'application/vnd.google-apps.document' });
      if (reason === 'pending') t.pm.onModify('doc.pdf');
      if (reason === 'missing local file') vi.spyOn(t.vault, 'exists').mockResolvedValue(false);
      await t.pm.pushDirty();
      expect(t.updateBinary).not.toHaveBeenCalled();
      expect(t.writes).toEqual([]);
      t.pm.dispose();
    });

    it('PDF modified here, drive unchanged: pushed byte for byte', async () => {
      const t = await setupBin('annotated', { headRevisionId: 'r1', md5Checksum: md5(bin('base')) });
      await t.pm.flush('doc.pdf');
      expect(t.updateBinary).toHaveBeenCalledWith('D', bin('annotated'), 'application/pdf');
      expect(t.conflicts).toEqual([]);
      expect(t.index.get('doc.pdf')?.md5Checksum).toBe(md5(bin('annotated')));
      expect(t.index.get('doc.pdf')?.headRevisionId).toBe('r9');
    });

    it('unchanged here: nothing is pushed', async () => {
      const t = await setupBin('base', { headRevisionId: 'r1' });
      await t.pm.flush('doc.pdf');
      expect(t.updateBinary).not.toHaveBeenCalled();
    });

    it('modified on both sides: drive version set aside, local one pushed', async () => {
      const t = await setupBin('annotated', { headRevisionId: 'r2', md5Checksum: md5(bin('drive')) });
      await t.pm.flush('doc.pdf');
      expect(t.conflicts).toEqual(['doc (conflit L).pdf']);
      expect(t.writes).toEqual(['doc (conflit L).pdf']);
      expect(t.updateBinary).toHaveBeenCalled();
    });
  });
});

describe('independent devices interleaving writes', () => {
  it.each(['text', 'binary'])('retains both %s revisions when both devices read the same predecessor', async kind => {
    const bytes = (text: string) => new TextEncoder().encode(text).buffer;
    let reads = 0; let release!: () => void;
    const bothRead = new Promise<void>(resolve => { release = resolve; });
    const versions: { content: string; retained: boolean }[] = [];
    const http: HttpFn = async request => {
      let data: object;
      if (request.method === 'PATCH') {
        const content = typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body);
        versions.push({ content, retained: new URL(request.url).searchParams.get('keepRevisionForever') === 'true' });
        data = { headRevisionId: `r${versions.length}`, md5Checksum: md5(bytes(content)) };
      } else {
        if (++reads === 2) release();
        await bothRead; // both clients see r0 before either can upload
        data = { headRevisionId: 'r0', md5Checksum: md5(bytes('base')) };
      }
      return { status: 200, text: JSON.stringify(data), json: <T>() => data as T };
    };
    const clients = await Promise.all(['alpha', 'beta'].map(async content => {
      const index = new MirrorIndex(ad()); await index.load();
      const path = kind === 'text' ? 'n.md' : 'n.pdf';
      await index.set(path, ENTRY({ headRevisionId: 'r0', syncedHash: hashContent('base'),
        mimeType: kind === 'text' ? 'text/markdown' : 'application/pdf', md5Checksum: md5(bytes('base')) }));
      const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced(path, true);
      const vault = { ...vaultReturning(content), readBinary: async () => bytes(content) };
      return { path, index, push: new PushManager({ vault, drive: new DriveClient(http, async () => 'AT'), index, state }) };
    }));
    await Promise.all(clients.map(client => client.push.flush(client.path)));
    // A last-writer-wins head is unavoidable without a verified media CAS. The
    // losing upload remains a durable revision, rather than purgeable history.
    expect(versions.filter(version => version.retained).map(version => version.content).sort()).toEqual(['alpha', 'beta']);
    expect(new Set(clients.map(client => client.index.get(client.path)?.headRevisionId)).size).toBe(2);
  });
});
