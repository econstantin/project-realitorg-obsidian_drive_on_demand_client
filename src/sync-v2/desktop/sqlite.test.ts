// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { NativeHost } from './native-host';
import { SqliteMetadata } from './sqlite';

// The helper uses Apple filesystem primitives; other hosts remain unqualified.
describe.runIf(process.platform === 'darwin')('macOS native SQLite contracts', () => {
let directory: string; let helper: string;
beforeAll(async () => {
  directory = await fs.mkdtemp(join(tmpdir(), 'v2-sqlite-contract-')); helper = join(directory, 'helper');
  execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', 'native/v2-vault-helper.c', '-lsqlite3', '-o', helper]);
});
afterAll(async () => { await fs.rm(directory, { recursive: true, force: true }); });
async function open(name: string) {
  const root = join(directory, name); await fs.mkdir(root, { recursive: true });
  const host = await NativeHost.open(root, helper);
  return { root, host, store: await SqliteMetadata.open(root, host) };
}
describe('actual desktop SQLite metadata contracts', () => {
  it('refuses legacy state even when an empty database already exists', async () => {
    const root = join(directory, 'legacy'); await fs.mkdir(root);
    await fs.writeFile(join(root, 'transactions.bin'), 'old pending state'); await fs.writeFile(join(root, 'metadata.sqlite'), '');
    const host = await NativeHost.open(root, helper);
    await expect(SqliteMetadata.open(root, host)).rejects.toThrow();
    expect(await fs.readFile(join(root, 'transactions.bin'), 'utf8')).toBe('old pending state');
    expect((await fs.stat(join(root, 'metadata.sqlite'))).size).toBe(0);
  });
  it('does not acknowledge or partially retain a transaction when SQLite reaches capacity', async () => {
    const { root, host, store } = await open('full');
    await store.commit([{ key: 'cursor', value: 'safe' }]); await store.close();
    const limited = await SqliteMetadata.open(root, host, 8);
    await expect(limited.commit([{ key: 'cursor', value: 'unsafe' }, { key: 'large-metadata', value: 'x'.repeat(100000) }])).rejects.toThrow();
    await limited.close();
    const recovered = await SqliteMetadata.open(root, host);
    try { expect((await recovered.load()).get('cursor')).toBe('safe'); expect((await recovered.load()).has('large-metadata')).toBe(false); }
    finally { await recovered.close(); }
  });
  it('acknowledges complete transactions, reopens and refuses concurrent ownership', async () => {
    const { root, host, store } = await open('commit');
    try {
      await store.commit([{ key: 'baseline', value: 'accepted' }, { key: 'cursor', value: 'page-2' }]);
      await expect(SqliteMetadata.open(root, host)).rejects.toThrow('already open');
    } finally { await store.close(); }
    const recovered = await SqliteMetadata.open(root, host);
    try { expect(await recovered.load()).toEqual(new Map([['baseline', 'accepted'], ['cursor', 'page-2']])); }
    finally { await recovered.close(); }
  });
  it('rejects file bytes before committing any metadata', async () => {
    const { store } = await open('bytes');
    try {
      await expect(store.commit([{ key: 'cursor', value: 'unsafe' }, { key: 'work', value: { contents: new Uint8Array([0, 255]) } }])).rejects.toThrow('metadata');
      expect((await store.load()).has('cursor')).toBe(false);
    } finally { await store.close(); }
  });
  it('rolls back a transaction interrupted by actual helper death', async () => {
    const { root, host, store } = await open('crash');
    await store.commit([{ key: 'cursor', value: 'safe' }]); await store.close();
    const child = host.spawn('metadata', '');
    const output: Buffer[] = []; child.stdout.on('data', (value: Buffer) => output.push(value));
    await new Promise<void>(resolve => child.stdout.once('data', () => resolve()));
    const staged = new Promise<void>(resolve => child.stdout.on('data', () => { if (Buffer.concat(output).includes('STAGED\n')) resolve(); }));
    child.stdin.write('B 2\nP 6 8\ncursor"unsafe"P 9 100\nbaselinepartial');
    // STAGED is explicitly not a commit acknowledgement.
    await staged;
    const closed = once(child, 'close'); child.kill('SIGKILL'); await closed;
    const recovered = await SqliteMetadata.open(root, host);
    try { expect((await recovered.load()).get('cursor')).toBe('safe'); expect((await recovered.load()).has('baseline')).toBe(false); }
    finally { await recovered.close(); }
  });
  it('does not follow a substituted database symlink', async () => {
    const { root, host, store } = await open('symlink'); await store.close();
    const other = join(directory, 'outside'); await fs.writeFile(other, 'keep');
    await fs.rename(join(root, 'metadata.sqlite'), join(root, 'saved.sqlite'));
    await fs.symlink(other, join(root, 'metadata.sqlite'));
    await expect(SqliteMetadata.open(root, host)).rejects.toThrow();
    expect(await fs.readFile(other, 'utf8')).toBe('keep');
  });
});

});
