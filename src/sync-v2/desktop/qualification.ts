import * as fs from 'node:fs/promises';
import { join, relative } from 'node:path';
import { tmpdir, release } from 'node:os';
import { createHash } from 'node:crypto';
import { DesktopVault } from './vault';
import { SqliteMetadata } from './sqlite';
import { SyncStore } from '../store';
import { once } from 'node:events';
import { PipeReader } from './native-host';

/** Run this exact adapter in the actual Obsidian renderer. Generated local data
 * only: no credentials, provider requests, existing ledgers or vault content. */
export async function runDesktopContracts(helper: string) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'v2-host-contract-'));
  const configDir = 'generated-contract-config';
  const vault = await DesktopVault.open(directory, configDir, helper);
  const state = await vault.privateDirectory(`${configDir}/contracts`);
  const sqlite = new TextDecoder().decode((await vault.host.execute('sqlite-version', '')).bytes).trim();
  const binding = { accountId: 'generated-account', rootId: 'generated-root', deviceId: 'generated-device', vaultId: 'generated-vault', epoch: 1 };
  let metadata = await SqliteMetadata.open(state, vault.host);
  try {
    const store = await SyncStore.open(metadata, binding);
    await store.transact(tx => { tx.put('cursor', 'safe'); tx.put('baseline', 'accepted'); });
  } finally { await metadata.close(); }
  metadata = await SqliteMetadata.open(state, vault.host);
  try {
    const reopened = await SyncStore.open(metadata, binding);
    if (reopened.get('cursor') !== 'safe' || reopened.get('baseline') !== 'accepted') throw new Error('Acknowledged transaction did not survive reopen');
    let refused = false;
    try { await SyncStore.open(metadata, { ...binding, deviceId: 'other-device' }); } catch { refused = true; }
    if (!refused) throw new Error('Foreign binding accepted');
  } finally { await metadata.close(); }
  const limited = await SqliteMetadata.open(state, vault.host, 8);
  let fullRefused = false;
  try { await limited.commit([{ key: 'cursor', value: 'unsafe' }, { key: 'over-capacity', value: 'x'.repeat(100000) }]); }
  catch { fullRefused = true; }
  finally { await limited.close(); }
  metadata = await SqliteMetadata.open(state, vault.host);
  try { if (!fullRefused || (await metadata.load()).get('cursor') !== 'safe') throw new Error('Capacity failure manufactured progress'); }
  finally { await metadata.close(); }
  const interrupted = vault.host.spawn('metadata', relative(vault.host.base, state));
  const closed = once(interrupted, 'close'); const reader = new PipeReader(interrupted.stdout);
  try {
    if (await reader.line() !== 'READY') throw new Error('Crash probe storage failed to open');
    interrupted.stdin.write('B 2\nP 6 8\ncursor"unsafe"P 8 100\nbaselinepartial');
    if (await reader.line() !== 'STAGED') throw new Error('Crash probe did not reach a staged transaction');
  } finally { interrupted.kill('SIGKILL'); await closed; }
  metadata = await SqliteMetadata.open(state, vault.host);
  try { const rows = await metadata.load(); if (rows.get('cursor') !== 'safe' || rows.get('baseline') !== 'accepted') throw new Error('Process death retained an incomplete transaction'); }
  finally { await metadata.close(); }
  const raceSize = 4 * 1024 * 1024; const mutable = join(directory, 'changing.bin'); await fs.writeFile(mutable, Buffer.alloc(raceSize));
  const originalRead = vault.host.readStream.bind(vault.host); let changed = false;
  vault.host.readStream = async function* (path, offset) {
    for await (const chunk of originalRead(path, offset)) { if (!changed) { changed = true; await fs.writeFile(mutable, Buffer.alloc(raceSize, 1)); } yield chunk; }
  };
  const frozen = await vault.capture('changing.bin'); vault.host.readStream = originalRead;
  if (!changed || frozen?.fingerprint !== `sha256:${createHash('sha256').update(Buffer.alloc(raceSize)).digest('hex')}`) throw new Error('Source capture mixed generations');
  const source = await fs.open(join(directory, 'generated.mp4'), 'w'); await source.truncate(129 * 1024 * 1024); await source.close();
  const content = await vault.capture('generated.mp4'); if (!content) throw new Error('Large capture failed');
  let maximumChunk = 0, bytes = 0; const hash = createHash('sha256');
  for await (const chunk of vault.artifacts.open(content)) { maximumChunk = Math.max(maximumChunk, chunk.byteLength); bytes += chunk.byteLength; hash.update(chunk); }
  if (bytes !== content.size || maximumChunk > 1024 * 1024 || `sha256:${hash.digest('hex')}` !== content.fingerprint) throw new Error('Artifact stream contract failed');
  const attempts = await Promise.all([vault.install('published.mp4', null, content), vault.install('published.mp4', null, content)]);
  if (attempts.filter(Boolean).length !== 1) throw new Error('Exclusive publication failed');
  await fs.writeFile(join(directory, 'published.mp4'), 'NEW LOCAL EDIT');
  await vault.artifacts.verify(content);
  if (await vault.install('published.mp4', await vault.currentFingerprint('published.mp4'), content)) throw new Error('Unsupported replacement was enabled');
  if (await fs.readFile(join(directory, 'published.mp4'), 'utf8') !== 'NEW LOCAL EDIT') throw new Error('Local edit was overwritten');
  return {
    host: { platform: process.platform, release: release(), arch: process.arch, node: process.versions.node, electron: process.versions.electron, sqlite },
    transactions: { acknowledgedReopen: true, foreignBindingRefused: true, sqliteCapacityRollback: true, helperCrashRollback: true },
    artifacts: { bytes, maximumChunk, survivesPublicationEdits: true, sourceSnapshotCoherent: true },
    publication: { competingCreateWinners: 1, existingReplacementBlocked: true }, directory,
  };
}
