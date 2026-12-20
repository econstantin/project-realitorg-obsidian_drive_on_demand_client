import { describe, it, expect } from 'vitest';
import { SelectiveSyncState } from './selective-sync-state';
import type { PersistAdapter } from '../auth/token-store';

function mem() {
  const raw: Record<string, unknown> = {};
  const adapter: PersistAdapter = { async load() { return raw; }, async save(d) { Object.keys(raw).forEach((k) => delete raw[k]); Object.assign(raw, d); } };
  return { adapter, raw };
}

describe('SelectiveSyncState', () => {
  it('pruneMissingChildren : forgets what no longer exists, keeps the rest, folder no longer "partial"', async () => {
    const { adapter } = mem();
    const s = new SelectiveSyncState(adapter); await s.load();
    await s.setFileSynced('dir/gone.md', true);
    await s.setFolderFull('dir/vide', [], [], true);
    await s.setFileSynced('dir/sub/keep.md', true);
    await s.setFileSynced('dir2/a.md', true);
    expect(await s.pruneMissingChildren('dir', new Set(['sub']))).toBe(true);
    expect(s.isSynced('dir/gone.md')).toBe(false);
    expect(s.folderState('dir/vide')).toBe('unchecked');
    expect(s.isSynced('dir/sub/keep.md')).toBe(true);
    expect(s.isSynced('dir2/a.md')).toBe(true);
    expect(await s.pruneMissingChildren('dir', new Set(['sub']))).toBe(false);
    await s.pruneMissingChildren('dir', new Set());
    expect(s.folderState('dir')).toBe('unchecked');
  });

  it('file: checked if synced, otherwise unchecked', async () => {
    const { adapter } = mem();
    const s = new SelectiveSyncState(adapter); await s.load();
    expect(s.fileState('a.md')).toBe('unchecked');
    await s.setFileSynced('a.md', true);
    expect(s.fileState('a.md')).toBe('checked');
    expect(s.isSynced('a.md')).toBe(true);
    await s.setFileSynced('a.md', false);
    expect(s.fileState('a.md')).toBe('unchecked');
  });

  it('folder: unchecked / partial / checked', async () => {
    const { adapter } = mem();
    const s = new SelectiveSyncState(adapter); await s.load();
    expect(s.folderState('dir')).toBe('unchecked');
    await s.setFileSynced('dir/x.md', true);            // a checked descendant
    expect(s.folderState('dir')).toBe('partial');
    await s.setFolderFull('dir', ['dir/x.md', 'dir/y.md'], [], true);
    expect(s.folderState('dir')).toBe('checked');
    expect(s.fileState('dir/y.md')).toBe('checked');
  });

  it('unchecking a file under a full folder → folder goes back to partial', async () => {
    const { adapter } = mem();
    const s = new SelectiveSyncState(adapter); await s.load();
    await s.setFolderFull('dir', ['dir/x.md', 'dir/y.md'], [], true);
    expect(s.folderState('dir')).toBe('checked');
    await s.setFileSynced('dir/x.md', false);
    expect(s.folderState('dir')).toBe('partial');       // y.md still synced
    expect(s.fileState('dir/x.md')).toBe('unchecked');
    expect(s.fileState('dir/y.md')).toBe('checked');
  });

  it('unchecking a full folder removes its whole subtree', async () => {
    const { adapter } = mem();
    const s = new SelectiveSyncState(adapter); await s.load();
    await s.setFolderFull('dir', ['dir/x.md', 'dir/sub/z.md'], ['dir/sub'], true);
    expect(s.folderState('dir/sub')).toBe('checked');
    expect(s.syncedUnder('dir').sort()).toEqual(['dir/sub/z.md', 'dir/x.md']);
    await s.setFolderFull('dir', [], [], false);
    expect(s.folderState('dir')).toBe('unchecked');
    expect(s.folderState('dir/sub')).toBe('unchecked');
    expect(s.syncedUnder('dir')).toEqual([]);
  });

  it('persists and reloads', async () => {
    const { adapter } = mem();
    const a = new SelectiveSyncState(adapter); await a.load();
    await a.setFileSynced('n.md', true);
    const b = new SelectiveSyncState(adapter); await b.load();
    expect(b.fileState('n.md')).toBe('checked');
  });

  it('a sibling prefix does not make a folder partial', async () => {
    const { adapter } = mem();
    const s = new SelectiveSyncState(adapter); await s.load();
    await s.setFileSynced('ab/x.md', true);
    // 'a' must NOT be partial because of 'ab/...'
    expect(s.folderState('a')).toBe('unchecked');
    expect(s.folderState('ab')).toBe('partial');
  });

  it('unchecking a file 3 levels deep demotes ALL intermediate full folders', async () => {
    const { adapter } = mem();
    const s = new SelectiveSyncState(adapter); await s.load();
    await s.setFolderFull('a', ['a/b/c.md', 'a/b/d.md'], ['a/b'], true);
    expect(s.folderState('a')).toBe('checked');
    expect(s.folderState('a/b')).toBe('checked');
    await s.setFileSynced('a/b/c.md', false);
    // a and a/b go back to partial (d.md still synced)
    expect(s.folderState('a')).toBe('partial');
    expect(s.folderState('a/b')).toBe('partial');
    expect(s.fileState('a/b/d.md')).toBe('checked');
  });

  it('invalidates a directory and its ancestors without losing completed descendants', async () => {
    const { adapter } = mem(); const state = new SelectiveSyncState(adapter); await state.load();
    await state.setFolderFull('a', ['a/b/c/note.md'], ['a/b', 'a/b/c'], true);
    await state.markFolderIncomplete('a/b');
    expect(state.folderState('a')).toBe('partial'); expect(state.folderState('a/b')).toBe('partial');
    expect(state.folderState('a/b/c')).toBe('checked'); expect(state.isSynced('a/b/c/note.md')).toBe(true);
  });

  it('allSynced lists all synced files', async () => {
    const { adapter } = mem();
    const s = new SelectiveSyncState(adapter); await s.load();
    await s.setFileSynced('a.md', true);
    await s.setFileSynced('b/c.md', true);
    expect(s.allSynced().sort()).toEqual(['a.md', 'b/c.md']);
  });

  it('allFullFolders lists all folders marked full', async () => {
    const { adapter } = mem();
    const s = new SelectiveSyncState(adapter); await s.load();
    await s.setFolderFull('a', [], [], true);
    await s.setFolderFull('b/c', [], [], true);
    expect(s.allFullFolders().sort()).toEqual(['a', 'b/c']);
  });

  it('NFC : a file synced in NFD (Drive/macOS) is recognized when Obsidian queries in NFC', async () => {
    const { adapter } = mem();
    const base = 'notes datées/x.md';
    const s = new SelectiveSyncState(adapter); await s.load();
    await s.setFileSynced(base.normalize('NFD'), true); // stored from Drive (NFD)
    expect(s.isSynced(base.normalize('NFC'))).toBe(true); // queried by Obsidian (NFC)
    expect(s.fileState(base.normalize('NFC'))).toBe('checked');
  });

  it('NFC : migration on load — persisted NFD keys match an NFC query', async () => {
    const { adapter, raw } = mem();
    const base = 'dossier é/fichier.md';
    raw.syncedFiles = [base.normalize('NFD')]; // legacy state in NFD
    const s = new SelectiveSyncState(adapter); await s.load();
    expect(s.isSynced(base.normalize('NFC'))).toBe(true);
  });
});

describe('durable unchanged selections', () => {
  it.each(['file', 'folder'])('retries a failed %s save before treating a selection as already persisted', async kind => {
    let stored: Record<string, unknown> = {};
    let fail = true;
    let saves = 0;
    const state = new SelectiveSyncState({
      load: async () => structuredClone(stored),
      save: async data => { saves++; if (fail) { fail = false; throw new Error('disk failure'); } stored = structuredClone(data); },
    });
    await state.load();
    const select = () => kind === 'file' ? state.setFileSynced('note.md', true)
      : state.setFolderFull('folder', ['note.md'], ['folder/sub'], true);
    await expect(select()).rejects.toThrow('disk failure');
    await select(); await select();
    expect(saves).toBe(2);
    const restored = new SelectiveSyncState({ load: async () => stored, save: async () => {} });
    await restored.load();
    expect(restored.isSynced('note.md')).toBe(true);
    if (kind === 'folder') {
      expect(restored.folderState('folder')).toBe('checked');
      expect(restored.folderState('folder/sub')).toBe('checked');
    }
  });
});
