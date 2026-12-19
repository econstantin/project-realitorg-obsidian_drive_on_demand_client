import { describe, it, expect, vi } from 'vitest';
import { Hydrator } from './hydrator';
import { MirrorIndex, type MirrorEntry } from './mirror-index';
import type { VaultOps } from './tree-mirror';
import type { PersistAdapter } from '../auth/token-store';
import { DriveClient } from '../drive/drive-client';
import type { HttpFn, HttpResponse } from '../http';

function idx() {
  const raw: Record<string, unknown> = {};
  const adapter: PersistAdapter = { async load() { return raw; }, async save(d) { Object.assign(raw, d); } };
  return new MirrorIndex(adapter);
}
function fakeVault() {
  const written: Record<string, string> = {};
  const vault: VaultOps = {
    exists: async () => true, createFolder: async () => {}, createStub: async () => {},
    writeText: async (p, d) => { written[p] = d; }, writeBinary: async () => {}, readText: async () => '',
    readBinary: async () => new ArrayBuffer(0),
    remove: async () => {},
    isEmptyFolder: () => false,
    rename: async () => {}, listChildren: () => [],
  };
  return { vault, written };
}
const entry = (o: Partial<MirrorEntry>): MirrorEntry => ({
  driveId: 'D', mimeType: 'text/markdown', isFolder: false, hydrated: false, pinned: false, ...o,
});
function driveReturning(text: string): DriveClient {
  const res: HttpResponse = { status: 200, text, json: <T>() => JSON.parse(text) as T };
  const http = vi.fn(async () => res) as unknown as HttpFn;
  return new DriveClient(http, async () => 'AT');
}

describe('Hydrator.hydrate', () => {

  it.each([false, true])('preserves nonempty incomplete stubs before downloading (binary=%s)', async (binary) => {
    const path = binary ? 'file.pdf' : 'n.md';
    const index = idx(); await index.load();
    await index.set(path, entry({ mimeType: binary ? 'application/pdf' : 'text/plain' }));
    const { vault } = fakeVault();
    vi.spyOn(vault, 'readText').mockResolvedValue('local edit');
    vi.spyOn(vault, 'readBinary').mockResolvedValue(new Uint8Array([7]).buffer);
    const textWrite = vi.spyOn(vault, 'writeText');
    const binaryWrite = vi.spyOn(vault, 'writeBinary');
    const drive = driveReturning('remote');
    const textRead = vi.spyOn(drive, 'readText');
    const binaryRead = vi.spyOn(drive, 'readBinary').mockResolvedValue(new Uint8Array([9]).buffer);
    await expect(new Hydrator(vault, index, drive).hydrate(path)).rejects.toThrow('local content');
    expect(textRead).not.toHaveBeenCalled();
    expect(binaryRead).not.toHaveBeenCalled();
    expect(textWrite).not.toHaveBeenCalled();
    expect(binaryWrite).not.toHaveBeenCalled();
    expect(index.get(path)?.hydrated).toBe(false);
  });

  it.each([false, true])('preserves edits made during a download (binary=%s)', async (binary) => {
    const path = binary ? 'file.pdf' : 'n.md';
    const index = idx(); await index.load();
    await index.set(path, entry({ mimeType: binary ? 'application/pdf' : 'text/plain' }));
    const { vault } = fakeVault();
    let edited = false;
    vi.spyOn(vault, 'readText').mockImplementation(async () => edited ? 'local edit' : '');
    vi.spyOn(vault, 'readBinary').mockImplementation(async () => new Uint8Array(edited ? [7] : []).buffer);
    const textWrite = vi.spyOn(vault, 'writeText');
    const binaryWrite = vi.spyOn(vault, 'writeBinary');
    const drive = driveReturning('remote');
    vi.spyOn(drive, 'readText').mockImplementation(async () => { edited = true; return 'remote'; });
    vi.spyOn(drive, 'readBinary').mockImplementation(async () => { edited = true; return new Uint8Array([9]).buffer; });
    await expect(new Hydrator(vault, index, drive).hydrate(path)).rejects.toThrow('local content');
    expect(textWrite).not.toHaveBeenCalled();
    expect(binaryWrite).not.toHaveBeenCalled();
    expect(index.get(path)?.hydrated).toBe(false);
    expect(index.get(path)?.syncedHash).toBeUndefined();
  });

  it('coalesces concurrent hydration of the same NFC path', async () => {
    const index = idx(); await index.load();
    await index.set('été.md', entry({}));
    const { vault } = fakeVault();
    const drive = driveReturning('remote');
    let release!: (value: string) => void;
    const read = vi.spyOn(drive, 'readText').mockImplementation(() => new Promise<string>((resolve) => { release = resolve; }));
    const write = vi.spyOn(vault, 'writeText');
    const h = new Hydrator(vault, index, drive);
    const first = h.hydrate('été.md');
    const second = h.hydrate('été.md'.normalize('NFD'));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    release('remote');
    expect(await Promise.all([first, second])).toEqual(['hydrated', 'hydrated']);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('does not write a stale download after the path is rebound to another Drive file', async () => {
    const index = idx(); await index.load();
    await index.set('n.md', entry({ driveId: 'OLD' }));
    const { vault } = fakeVault();
    const write = vi.spyOn(vault, 'writeText');
    const drive = driveReturning('remote');
    vi.spyOn(drive, 'readText').mockImplementation(async () => {
      await index.set('n.md', entry({ driveId: 'NEW' }));
      return 'old remote';
    });
    await expect(new Hydrator(vault, index, drive).hydrate('n.md')).rejects.toThrow('target changed');
    expect(write).not.toHaveBeenCalled();
    expect(index.get('n.md')?.driveId).toBe('NEW');
    expect(index.get('n.md')?.hydrated).toBe(false);
  });

  it('does not mark a replacement entry hydrated if the path changes during the write', async () => {
    const index = idx(); await index.load();
    await index.set('n.md', entry({ driveId: 'OLD' }));
    const { vault } = fakeVault();
    vi.spyOn(vault, 'writeText').mockImplementation(async () => { await index.set('n.md', entry({ driveId: 'NEW' })); });
    await expect(new Hydrator(vault, index, driveReturning('remote')).hydrate('n.md')).rejects.toThrow('target changed');
    expect(index.get('n.md')).toMatchObject({ driveId: 'NEW', hydrated: false });
  });

  it('downloads the text, writes the file, marks hydrated', async () => {
    const index = idx(); await index.load();
    await index.set('n.md', entry({ driveId: 'D1' }));
    const { vault, written } = fakeVault();
    const h = new Hydrator(vault, index, driveReturning('# contenu'));
    expect(await h.hydrate('n.md')).toBe('hydrated');
    expect(written['n.md']).toBe('# contenu');
    expect(index.get('n.md')?.hydrated).toBe(true);
  });

  it('returns already if already hydrated', async () => {
    const index = idx(); await index.load();
    await index.set('n.md', entry({ hydrated: true }));
    const { vault } = fakeVault();
    expect(await new Hydrator(vault, index, driveReturning('x')).hydrate('n.md')).toBe('already');
  });

  it('classifies folder / google-native / not-mirrored', async () => {
    const index = idx(); await index.load();
    await index.set('dir', entry({ isFolder: true, hydrated: true }));
    await index.set('doc', entry({ mimeType: 'application/vnd.google-apps.document' }));
    const { vault } = fakeVault();
    const h = new Hydrator(vault, index, driveReturning('x'));
    expect(await h.hydrate('dir')).toBe('folder');
    expect(await h.hydrate('doc')).toBe('google-native');
    expect(await h.hydrate('inconnu')).toBe('not-mirrored');
  });

  it('hydrates a binary file via readBinary/writeBinary (not readText)', async () => {
    const index = idx(); await index.load();
    await index.set('img.png', entry({ mimeType: 'image/png' }));
    const { vault } = fakeVault();
    const writeBinarySpy = vi.spyOn(vault, 'writeBinary');
    const drive = driveReturning('ignored for this test'); // real DriveClient, readText not relevant here
    const buf = new Uint8Array([1, 2, 3]).buffer;
    vi.spyOn(drive, 'readBinary').mockResolvedValue(buf);
    const readTextSpy = vi.spyOn(drive, 'readText');
    const h = new Hydrator(vault, index, drive);
    expect(await h.hydrate('img.png')).toBe('hydrated');
    expect(writeBinarySpy).toHaveBeenCalledWith('img.png', buf);
    expect(index.get('img.png')?.hydrated).toBe(true);
    expect(readTextSpy).not.toHaveBeenCalled();
  });

  it('hydrates a .md with a generic MIME (application/octet-stream) via extension', async () => {
    const index = idx(); await index.load();
    await index.set('note.md', entry({ driveId: 'D1', mimeType: 'application/octet-stream' }));
    const { vault, written } = fakeVault();
    const h = new Hydrator(vault, index, driveReturning('# contenu md'));
    expect(await h.hydrate('note.md')).toBe('hydrated');
    expect(written['note.md']).toBe('# contenu md');
  });

  it('sets syncedHash after hydration', async () => {
    const index = idx(); await index.load();
    await index.set('n.md', entry({ driveId: 'D1' }));
    const { vault } = fakeVault();
    const h = new Hydrator(vault, index, driveReturning('# contenu'));
    await h.hydrate('n.md');
    expect(index.get('n.md')?.syncedHash).toBeTruthy();
  });
});

describe('hydration checkpoint', () => {
  it('persists the content baseline and hydrated flag in one checkpoint', async () => {
    let stored: Record<string, unknown> = {};
    const snapshots: Record<string, unknown>[] = [];
    const adapter: PersistAdapter = {
      load: async () => structuredClone(stored),
      save: async data => { stored = structuredClone(data); snapshots.push(structuredClone(data)); },
    };
    const index = new MirrorIndex(adapter); await index.load();
    await index.set('n.md', entry({}));
    snapshots.length = 0;
    const { vault } = fakeVault();
    await new Hydrator(vault, index, driveReturning('remote')).hydrate('n.md');
    expect(snapshots).toHaveLength(1);
    const restored = new MirrorIndex(adapter); await restored.load();
    expect(restored.get('n.md')?.hydrated).toBe(true);
    expect(typeof restored.get('n.md')?.syncedHash).toBe('string');
  });

  it('retains an incomplete durable entry if the checkpoint fails', async () => {
    let stored: Record<string, unknown> = {};
    let fail = false;
    const adapter: PersistAdapter = {
      load: async () => structuredClone(stored),
      save: async data => { if (fail) throw new Error('disk failure'); stored = structuredClone(data); },
    };
    const index = new MirrorIndex(adapter); await index.load();
    await index.set('n.md', entry({}));
    const { vault, written } = fakeVault();
    fail = true;
    await expect(new Hydrator(vault, index, driveReturning('remote')).hydrate('n.md')).rejects.toThrow('disk failure');
    expect(index.get('n.md')?.hydrated).toBe(false);
    const restored = new MirrorIndex(adapter); await restored.load();
    expect(restored.get('n.md')?.hydrated).toBe(false);
    expect(written['n.md']).toBe('remote');
  });
});
