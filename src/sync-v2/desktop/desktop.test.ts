// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { NativeHost } from './native-host';
import { FileJournal } from './journal';
import { DesktopVault } from './vault';
import { SyncStore } from '../store';
import { SqliteMetadata } from './sqlite';
import { FileArtifacts } from './artifacts';
import { createHash } from 'node:crypto';
import { SyncEngineV2 } from '../engine';
import { MemoryPersistence } from '../testing/memory-persistence';
import { MockGoogleDrive } from '../testing/mock-drive';
import { fingerprint } from '../model';
// The helper uses Apple filesystem primitives; other hosts remain unqualified.
describe.runIf(process.platform === 'darwin')('macOS native filesystem contracts', () => {
const directories: string[] = [];
let helperDirectory: string; let helper: string;
beforeAll(async () => {
  helperDirectory = await fs.mkdtemp(join(tmpdir(), 'v2-helper-')); helper = join(helperDirectory, 'vault-helper');
  execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', 'native/v2-vault-helper.c', '-lsqlite3', '-o', helper]);
});
afterAll(async () => { await fs.rm(helperDirectory, { recursive: true, force: true }); });
async function journal(directory: string, maximumBytes?: number) { return FileJournal.open(directory, await NativeHost.open(directory, helper), maximumBytes); }
async function temp() { const directory = await fs.mkdtemp(join(tmpdir(), 'v2-desktop-')); directories.push(directory); return directory; }
afterEach(async () => { for (const path of directories.splice(0)) await fs.rm(path, { recursive: true, force: true }); });
describe('desktop device journal', () => {
  it('persists complete transactions and staged binary bytes across close/reopen', async () => {
    const directory = await temp(); const first = await journal(directory);
    await first.commit([{ key: 'bytes', value: new Uint8Array([0, 255, 128]) }, { key: 'checkpoint', value: 'page-2' }]);
    await first.close(); const second = await journal(directory);
    expect((await second.load()).get('bytes')).toEqual(new Uint8Array([0, 255, 128]));
    expect((await second.load()).get('checkpoint')).toBe('page-2'); await second.close();
  });
  it('streams and compacts a legacy oversized journal while preserving its original and all checkpoints', async () => {
    const directory = await temp(); const first = await journal(directory);
    for (let page = 0; page < 40; page++) await first.commit([{ key: 'checkpoint', value: page }, { key: 'bytes', value: new Uint8Array([page, 255]) }]);
    await first.close();
    const file = join(directory, 'transactions.bin'); const original = await fs.readFile(file);
    expect(original.length).toBeGreaterThan(1024);
    const recovered = await journal(directory, 1024);
    try {
      expect((await recovered.load()).get('checkpoint')).toBe(39);
      expect((await recovered.load()).get('bytes')).toEqual(new Uint8Array([39, 255]));
      expect((await fs.stat(file)).size).toBeLessThan(1024);
      await expect(journal(directory)).rejects.toThrow('already open');
      await recovered.commit([{ key: 'after-recovery', value: true }]);
    } finally { await recovered.close(); }
    expect(await fs.readFile(join(directory, 'transactions.recovery.bin'))).toEqual(original);
    const reopened = await journal(directory, 1024);
    try { expect((await reopened.load()).get('after-recovery')).toBe(true); }
    finally { await reopened.close(); }
  });
  it('refuses growth beyond the reopen limit before modifying saved work', async () => {
    const directory = await temp(); const first = await journal(directory);
    await first.commit([{ key: 'checkpoint', value: 'saved' }, { key: 'bytes', value: new Uint8Array([0, 255]) }]);
    await first.close();
    const file = join(directory, 'transactions.bin'); const saved = await fs.readFile(file);
    // A lowered limit exercises the exact boundary without allocating a GiB.
    const full = await journal(directory, saved.length);
    try { await expect(full.commit([{ key: 'checkpoint', value: 'not saved' }])).rejects.toThrow('storage limit'); }
    finally { await full.close(); }
    expect(await fs.readFile(file)).toEqual(saved);
    const reopened = await journal(directory, saved.length);
    expect((await reopened.load()).get('checkpoint')).toBe('saved');
    expect((await reopened.load()).get('bytes')).toEqual(new Uint8Array([0, 255])); await reopened.close();
  });
  it('accounts for framing and queued commits at the exact capacity boundary', async () => {
    const directory = await temp(); const write = [{ key: 'checkpoint', value: 'first' }];
    const frameBytes = 136 + Buffer.byteLength(JSON.stringify(write));
    const store = await journal(directory, frameBytes * 2);
    try {
      await Promise.all([store.commit(write), store.commit([{ key: 'checkpoint', value: 'other' }])]);
      expect((await fs.stat(join(directory, 'transactions.bin'))).size).toBe(frameBytes * 2);
      await expect(store.commit(write)).rejects.toThrow('storage limit');
    } finally { await store.close(); }
    const reopened = await journal(directory, frameBytes * 2);
    try { expect((await reopened.load()).get('checkpoint')).toBe('other'); }
    finally { await reopened.close(); }
  });
  it('drops an incomplete tail, preserving the prior committed checkpoint', async () => {
    const directory = await temp(); const store = await journal(directory);
    await store.commit([{ key: 'checkpoint', value: 'good' }]); await store.close();
    await fs.appendFile(join(directory, 'transactions.bin'), '00000100partial');
    const reopened = await journal(directory); expect((await reopened.load()).get('checkpoint')).toBe('good');
    await reopened.commit([{ key: 'later', value: true }]); await reopened.close();
    const final = await journal(directory); expect((await final.load()).get('later')).toBe(true); await final.close();
  });
  it('refuses a corrupt complete frame and concurrent owners', async () => {
    const directory = await temp(); const store = await journal(directory);
    await expect(journal(directory)).rejects.toThrow('already open');
    await store.commit([{ key: 'x', value: 1 }]); await store.close();
    const bytes = await fs.readFile(join(directory, 'transactions.bin')); bytes[bytes.length - 1] ^= 1;
    await fs.writeFile(join(directory, 'transactions.bin'), bytes);
    await expect(journal(directory)).rejects.toThrow('Corrupt');
  });
  it('rejects a corrupt length instead of truncating an acknowledged transaction', async () => {
    const directory = await temp(); const store = await journal(directory);
    await store.commit([{ key: 'checkpoint', value: 'saved' }]); await store.close();
    const file = join(directory, 'transactions.bin'); const bytes = await fs.readFile(file);
    const length = Number.parseInt(bytes.subarray(0, 8).toString(), 16);
    bytes.write((length + 1).toString(16).padStart(8, '0'), 0); await fs.writeFile(file, bytes);
    await expect(journal(directory)).rejects.toThrow('Corrupt journal header');
    expect((await fs.readFile(file)).length).toBe(bytes.length);
  });
  it('releases the OS lock after helper death and recovers its partial write', async () => {
    const directory = await temp(); const first = await journal(directory); await first.commit([{ key: 'checkpoint', value: 'saved' }]); await first.close();
    const host = await NativeHost.open(directory, helper); const child = host.spawn('journal', '');
    await once(child.stdout, 'data'); child.stdin.write('A 100\npartial');
    await new Promise(resolve => setTimeout(resolve, 10)); const exited = once(child, 'close'); child.kill('SIGKILL'); await exited;
    const next = await journal(directory); expect((await next.load()).get('checkpoint')).toBe('saved'); await next.close();
  });
  it('reopens the actual sync store with its binding intact', async () => {
    const directory = await temp(); const binding = { accountId: 'account', rootId: 'root', deviceId: 'device', vaultId: 'vault', epoch: 1 };
    const host = await NativeHost.open(directory, helper); const artifacts = await FileArtifacts.open(host, 'artifacts');
    const content = await artifacts.put(new Uint8Array([1]));
    const first = await SqliteMetadata.open(directory, host); const store = await SyncStore.open(first, binding);
    await store.transact(tx => tx.put('work:pending', { content })); await first.close();
    const second = await SqliteMetadata.open(directory, host); const reopened = await SyncStore.open(second, binding);
    expect(reopened.get('work:pending')).toEqual({ content });
    expect(await artifacts.read(content)).toEqual(new Uint8Array([1])); await second.close();
  });
});
describe('desktop vault adapter', () => {
  it('collects only unreferenced startup artifacts and preserves pending/recovery references', async () => {
    const directory = await temp(); const vault = await DesktopVault.open(directory, '.obsidian', helper);
    const pending = await vault.artifacts.put(new Uint8Array([1])); const recovery = await vault.artifacts.put(new Uint8Array([2])); const orphan = await vault.artifacts.put(new Uint8Array([3]));
    const disk = new MemoryPersistence();
    const binding = { accountId: 'account', rootId: 'root', deviceId: 'device', vaultId: 'vault', epoch: 1 };
    const store = await SyncStore.open(disk, binding);
    await store.transact(tx => { tx.put('local:note.md', { content: pending }); tx.put('conflict:note.md', { remote: recovery }); });
    await vault.artifacts.collectUnreferenced(store.contentIds());
    expect(await vault.artifacts.read(pending)).toEqual(new Uint8Array([1])); expect(await vault.artifacts.read(recovery)).toEqual(new Uint8Array([2]));
    await expect(vault.artifacts.read(orphan)).rejects.toThrow('Missing');
    await store.transact(tx => tx.delete('local:note.md'));
    await vault.artifacts.collectUnreferenced(store.contentIds()); await expect(vault.artifacts.read(pending)).rejects.toThrow('Missing');
    expect(await vault.artifacts.read(recovery)).toEqual(new Uint8Array([2]));
  });
  it('isolates a symlink listing issue while uploading a healthy note', async () => {
    const directory = await temp(); await fs.writeFile(join(directory, 'healthy.md'), 'healthy');
    await fs.symlink(helperDirectory, join(directory, 'unsupported'));
    const vault = await DesktopVault.open(directory, '.obsidian', helper); const drive = new MockGoogleDrive(); const disk = new MemoryPersistence();
    const binding = { accountId: drive.accountId, rootId: drive.rootId, deviceId: 'device', vaultId: 'vault', epoch: 1 };
    let store = await SyncStore.open(disk, binding); let engine = new SyncEngineV2(store, drive, vault, binding, { configDir: '.obsidian' });
    expect((await engine.sync()).phase).toBe('blocked');
    expect([...drive.files.values()].some(file => file.name === 'healthy.md')).toBe(true); expect(store.count('scanIssue:')).toBe(1);
    await fs.unlink(join(directory, 'unsupported'));
    store = await SyncStore.open(disk, binding); engine = new SyncEngineV2(store, drive, vault, binding, { configDir: '.obsidian' });
    expect((await engine.sync()).phase).toBe('idle'); expect(store.count('scanIssue:')).toBe(0);
  });
  it('captures a coherent immutable generation while an external writer changes the source', async () => {
    const directory = await temp(); const vault = await DesktopVault.open(directory, '.obsidian', helper);
    const size = 4 * 1024 * 1024; await fs.writeFile(join(directory, 'source.bin'), Buffer.alloc(size));
    const read = vault.host.readStream.bind(vault.host); let changed = false;
    vault.host.readStream = async function* (path, offset) {
      for await (const chunk of read(path, offset)) {
        if (!changed) { changed = true; await fs.writeFile(join(directory, 'source.bin'), Buffer.alloc(size, 1)); }
        yield chunk;
      }
    };
    const snapshot = await vault.capture('source.bin'); expect(changed).toBe(true);
    const bytes = await vault.artifacts.read(snapshot!); expect(bytes.every(byte => byte === 0)).toBe(true);
    expect((await fs.readFile(join(directory, 'source.bin'))).every(byte => byte === 1)).toBe(true);
  });
  it('captures and publishes a 129 MiB attachment using bounded chunks', async () => {
    const directory = await temp(); const vault = await DesktopVault.open(directory, '.obsidian', helper);
    const file = await fs.open(join(directory, 'large.mp4'), 'w'); await file.truncate(129 * 1024 * 1024); await file.close();
    const content = await vault.capture('large.mp4'); expect(content?.size).toBe(129 * 1024 * 1024);
    let maximum = 0; let total = 0; const hash = createHash('sha256');
    for await (const chunk of vault.artifacts.open(content!)) { maximum = Math.max(maximum, chunk.byteLength); total += chunk.byteLength; hash.update(chunk); }
    expect(total).toBe(content!.size); expect(maximum).toBeLessThanOrEqual(1024 * 1024);
    expect(`sha256:${hash.digest('hex')}`).toBe(content!.fingerprint);
    expect(await vault.install('download.mp4', null, content!)).toBe(true);
    expect((await fs.stat(join(directory, 'download.mp4'))).size).toBe(content!.size);
  });
  it('leaves no vault file or partial artifact when source download fails', async () => {
    const directory = await temp(); const vault = await DesktopVault.open(directory, '.obsidian', helper);
    async function* interrupted() { yield new Uint8Array(65536); throw new Error('network failed'); }
    await expect(vault.artifacts.put(interrupted())).rejects.toThrow('network failed');
    expect(await vault.list()).toEqual([]);
    expect(await fs.readdir(join(directory, '.obsidian/plugins/drive-on-demand-v2-lab/artifacts'))).toEqual([]);
  });
  it('keeps a verified publication artifact immutable when the vault copy is edited', async () => {
    const directory = await temp(); const vault = await DesktopVault.open(directory, '.obsidian', helper);
    const content = await vault.artifacts.put(new TextEncoder().encode('REMOTE'));
    expect(await vault.install('note.md', null, content)).toBe(true);
    await fs.writeFile(join(directory, 'note.md'), 'EDITED');
    expect(new TextDecoder().decode(await vault.artifacts.read(content))).toBe('REMOTE');
  });
  it('publishes binary content atomically at an absent path and refuses replacement', async () => {
    const directory = await temp(); const vault = await DesktopVault.open(directory, '.obsidian', helper);
    const bytes = new Uint8Array([0, 255, 128]); expect(await vault.install('nested/file.bin', null, bytes)).toBe(true);
    expect(await vault.read('nested/file.bin')).toEqual(bytes);
    expect(await vault.install('nested/file.bin', await fingerprint(bytes), new Uint8Array([9]))).toBe(false);
    expect(await vault.install('nested/file.bin', null, new Uint8Array([9]))).toBe(false);
    expect(await vault.read('nested/file.bin')).toEqual(bytes);
    expect((await vault.list()).map(file => file.path)).toEqual(['nested/file.bin']);
  });
  it('allows only one concurrent publication and preserves the winning full bytes', async () => {
    const directory = await temp(); const vault = await DesktopVault.open(directory, '.obsidian', helper);
    const results = await Promise.all([vault.install('same.md', null, new Uint8Array([1])), vault.install('same.md', null, new Uint8Array([2]))]);
    expect(results.filter(Boolean)).toHaveLength(1); expect((await vault.read('same.md'))?.length).toBe(1);
  });
  it('refuses a replaced root inode and leaf symlink substitution', async () => {
    const directory = await temp(); const outside = await temp(); const vault = await DesktopVault.open(directory, '.obsidian', helper);
    await fs.writeFile(join(outside, 'private.md'), 'PRIVATE'); await fs.symlink(join(outside, 'private.md'), join(directory, 'note.md'));
    await expect(vault.read('note.md')).rejects.toThrow('Unsafe');
    const prior = directory + '-prior'; await fs.rename(directory, prior); directories.push(prior); await fs.mkdir(directory);
    await fs.writeFile(join(directory, 'note.md'), 'DIFFERENT ROOT');
    await expect(vault.read('note.md')).rejects.toThrow('Unsafe');
  });
  it('rejects excluded paths, traversal and symlink ancestors', async () => {
    const directory = await temp(); const outside = await temp(); const vault = await DesktopVault.open(directory, '.obsidian', helper);
    await expect(vault.install('../escape.md', null, new Uint8Array())).rejects.toThrow('unsafe');
    await expect(vault.read('.obsidian/app.json')).rejects.toThrow('unsafe');
    await fs.symlink(outside, join(directory, 'linked'));
    await expect(vault.install('linked/file.md', null, new Uint8Array())).rejects.toThrow('ancestor');
    expect(await fs.readdir(outside)).toEqual([]);
  });
});

});
