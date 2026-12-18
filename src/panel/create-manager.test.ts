import { describe, it, expect, vi } from 'vitest';
import { CreateManager } from './create-manager';
import { SyncEngine } from './sync-engine';
import { Hydrator } from '../mirror/hydrator';
import { MirrorIndex, type MirrorEntry } from '../mirror/mirror-index';
import { SelectiveSyncState } from './selective-sync-state';
import { DriveClient } from '../drive/drive-client';
import type { VaultOps } from '../mirror/tree-mirror';
import type { PersistAdapter } from '../auth/token-store';
import type { HttpFn, HttpResponse } from '../http';

function ad() { const raw: Record<string, unknown> = {}; const a: PersistAdapter = { async load() { return raw; }, async save(d) { Object.keys(raw).forEach((k) => delete raw[k]); Object.assign(raw, d); } }; return a; }
function driveObj() {
  const http = vi.fn<HttpFn>(async () => ({ status: 200, text: '{}', json: <T>() => ({}) as T }));
  return new DriveClient(http, async () => 'AT');
}
function vaultObj(local = 'contenu') {
  const vault: VaultOps = { exists: async () => true, createFolder: async () => {}, createStub: async () => {}, writeText: async () => {}, writeBinary: async () => {}, readText: async () => local, readBinary: async () => new ArrayBuffer(0), remove: async () => {}, isEmptyFolder: () => false, rename: async () => {}, listChildren: () => [] };
  return vault;
}
const folderEntry = (driveId: string): MirrorEntry => ({ driveId, mimeType: 'application/vnd.google-apps.folder', isFolder: true, hydrated: true, pinned: true });

describe('CreateManager.handleCreate', () => {
  it('does not upload through metadata left by an unsynced folder', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    const state = new SelectiveSyncState(ad()); await state.load();
    const drive = driveObj();
    const vault = vaultObj('private');
    const engine = new SyncEngine(vault, index, new Hydrator(vault, index, drive), drive, state);
    const folder = { id: 'DIR', name: 'dir', path: 'dir', isFolder: true };
    await engine.applyFolderSync(folder, []);
    await engine.unsyncFolder(folder);
    expect(index.has('dir')).toBe(false);
    // Legacy or interrupted cleanup can leave metadata, which is not permission.
    await index.set('dir', folderEntry('DIR'));
    expect(state.folderState('dir')).toBe('unchecked');
    const children = vi.spyOn(drive, 'children').mockResolvedValue([]);
    const upload = vi.spyOn(drive, 'createFile').mockResolvedValue({ id: 'PRIVATE' });
    const cm = new CreateManager({ index, state, drive, vault, rootId: () => 'root', autoUpload: () => false });
    expect(await cm.handleCreate('dir/private.md', false)).toBe('skipped');
    expect(children).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('does not treat a selected but untracked existing-file collision as upload permission', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR'));
    const state = new SelectiveSyncState(ad()); await state.load();
    await state.setFileSynced('dir/existing.md', true);
    const drive = driveObj();
    const upload = vi.spyOn(drive, 'createFile').mockResolvedValue({ id: 'PRIVATE' });
    const cm = new CreateManager({ index, state, drive, vault: vaultObj(), autoUpload: () => false });
    expect(await cm.handleCreate('dir/private.md', false)).toBe('skipped');
    expect(upload).not.toHaveBeenCalled();
  });

  it('uploads in a partially selected folder with a genuinely tracked selected file', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR'));
    await index.set('dir/existing.md', { driveId: 'OLD', mimeType: 'text/markdown', isFolder: false, hydrated: true, pinned: true });
    const state = new SelectiveSyncState(ad()); await state.load();
    await state.setFileSynced('dir/existing.md', true);
    const drive = driveObj(); vi.spyOn(drive, 'children').mockResolvedValue([]);
    const upload = vi.spyOn(drive, 'createFile').mockResolvedValue({ id: 'NEW' });
    const cm = new CreateManager({ index, state, drive, vault: vaultObj('selected'), autoUpload: () => false });
    expect(await cm.handleCreate('dir/new.md', false)).toBe('created');
    expect(upload).toHaveBeenCalledWith('DIR', 'new.md', 'selected');
  });

  it('does not bypass an unchecked tracked child through a partially selected parent', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR'));
    await index.set('dir/private', folderEntry('PRIVATE'));
    await index.set('dir/selected.md', { driveId: 'SELECTED', mimeType: 'text/markdown', isFolder: false, hydrated: true, pinned: true });
    const state = new SelectiveSyncState(ad()); await state.load();
    await state.setFileSynced('dir/selected.md', true);
    const drive = driveObj();
    const upload = vi.spyOn(drive, 'createFile');
    const cm = new CreateManager({ index, state, drive, vault: vaultObj(), autoUpload: () => false });
    expect(state.folderState('dir')).toBe('partial');
    expect(await cm.handleCreate('dir/private/note.md', false)).toBe('skipped');
    expect(upload).not.toHaveBeenCalled();
  });

  it('explicit broad opt-in permits uploads through an unselected tracked folder', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR'));
    const state = new SelectiveSyncState(ad()); await state.load();
    const drive = driveObj(); vi.spyOn(drive, 'children').mockResolvedValue([]);
    const upload = vi.spyOn(drive, 'createFile').mockResolvedValue({ id: 'NEW' });
    const cm = new CreateManager({ index, state, drive, vault: vaultObj('opted in'), autoUpload: () => true });
    expect(await cm.handleCreate('dir/new.md', false)).toBe('created');
    expect(upload).toHaveBeenCalledWith('DIR', 'new.md', 'opted in');
  });

  it('creates on Drive a file created under a synced folder', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR_DRIVE'));
    const state = new SelectiveSyncState(ad()); await state.load();
    await state.setFolderFull('dir', [], [], true);
    const drive = driveObj();
    const createFileSpy = vi.spyOn(drive, 'createFile').mockResolvedValue({ id: 'NEWFILE', headRevisionId: 'r1' });
    const cm = new CreateManager({ index, drive, vault: vaultObj('# hello'), state });
    expect(await cm.handleCreate('dir/note.md', false)).toBe('created');
    expect(createFileSpy).toHaveBeenCalledWith('DIR_DRIVE', 'note.md', '# hello');
    expect(index.get('dir/note.md')?.driveId).toBe('NEWFILE');
    expect(state.fileState('dir/note.md')).toBe('checked');
  });

  it('conflict copy: stays on this device, never uploaded', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR_DRIVE'));
    const state = new SelectiveSyncState(ad()); await state.load();
    const drive = driveObj(); const spy = vi.spyOn(drive, 'createFile');
    const cm = new CreateManager({ index, drive, vault: vaultObj(), state });
    expect(await cm.handleCreate('dir/note (conflit 2026-01-01_00-00-00).md', false)).toBe('skipped');
    expect(spy).not.toHaveBeenCalled();
  });

  it('automatic upload: note created in a folder present on the drive but not tracked', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    const state = new SelectiveSyncState(ad()); await state.load();
    const drive = driveObj();
    vi.spyOn(drive, 'children').mockImplementation(async (id: string) =>
      (id === 'root' ? [{ id: 'INBOX', name: '0 inbox', mimeType: 'application/vnd.google-apps.folder', modifiedTime: '' }] : []));
    const createFileSpy = vi.spyOn(drive, 'createFile').mockResolvedValue({ id: 'N', headRevisionId: 'r1' });
    const cm = new CreateManager({ index, drive, vault: vaultObj('x'), state, rootId: () => 'root', autoUpload: () => true });
    expect(await cm.handleCreate('0 inbox/idée.md', false)).toBe('created');
    expect(createFileSpy).toHaveBeenCalledWith('INBOX', 'idée.md', 'x');
    expect(await cm.handleCreate('absent/idée.md', false)).toBe('skipped'); // folder absent from the drive: never created
  });

  it('automatic upload off: nothing outside the tracked zone', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    const state = new SelectiveSyncState(ad()); await state.load();
    const drive = driveObj(); const spy = vi.spyOn(drive, 'createFile');
    const cm = new CreateManager({ index, drive, vault: vaultObj(), state, rootId: () => 'root', autoUpload: () => false });
    expect(await cm.handleCreate('note.md', false)).toBe('skipped');
    expect(spy).not.toHaveBeenCalled();
  });

  it('skips a file outside the synced zone', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    const state = new SelectiveSyncState(ad()); await state.load();
    const drive = driveObj(); const spy = vi.spyOn(drive, 'createFile');
    const cm = new CreateManager({ index, drive, vault: vaultObj(), state });
    expect(await cm.handleCreate('ailleurs/note.md', false)).toBe('skipped');
    expect(spy).not.toHaveBeenCalled();
  });

  it('skips what the plugin just created (deletion)', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR_DRIVE'));
    const state = new SelectiveSyncState(ad()); await state.load();
    const drive = driveObj(); const spy = vi.spyOn(drive, 'createFile');
    const cm = new CreateManager({ index, drive, vault: vaultObj(), state, wasPluginCreated: (p) => p === 'dir/note.md' });
    expect(await cm.handleCreate('dir/note.md', false)).toBe('skipped');
    expect(spy).not.toHaveBeenCalled();
  });

  it('creates the missing intermediate Drive folders', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR_DRIVE'));
    const state = new SelectiveSyncState(ad()); await state.load();
    await state.setFolderFull('dir', [], [], true);
    const drive = driveObj();
    const createDriveFolderSpy = vi.spyOn(drive, 'createDriveFolder').mockResolvedValue({ id: 'SUB_DRIVE' });
    const createFileSpy = vi.spyOn(drive, 'createFile').mockResolvedValue({ id: 'NEWFILE', headRevisionId: 'r1' });
    const cm = new CreateManager({ index, drive, vault: vaultObj('x'), state });
    // 'dir/nuovo/note.md' : 'dir' is tracked, 'dir/nuovo' missing
    expect(await cm.handleCreate('dir/nuovo/note.md', false)).toBe('created');
    expect(createDriveFolderSpy).toHaveBeenCalledWith('DIR_DRIVE', 'nuovo');
    expect(createFileSpy).toHaveBeenCalledWith('SUB_DRIVE', 'note.md', 'x');
    expect(index.get('dir/nuovo')?.driveId).toBe('SUB_DRIVE');
  });

  it('creates a FOLDER on Drive when a folder is created under a synced zone', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR_DRIVE'));
    const state = new SelectiveSyncState(ad()); await state.load();
    await state.setFolderFull('dir', [], [], true);
    const drive = driveObj();
    const createDriveFolderSpy = vi.spyOn(drive, 'createDriveFolder').mockResolvedValue({ id: 'NEWDIR' });
    const cm = new CreateManager({ index, drive, vault: vaultObj(), state });
    expect(await cm.handleCreate('dir/nouveau', true)).toBe('created');
    expect(createDriveFolderSpy).toHaveBeenCalledWith('DIR_DRIVE', 'nouveau');
    expect(index.get('dir/nouveau')?.driveId).toBe('NEWDIR');
    expect(index.get('dir/nouveau')?.isFolder).toBe(true);
  });

  it('skips an already indexed path', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR_DRIVE'));
    await index.set('dir/note.md', { driveId: 'X', mimeType: 'text/markdown', isFolder: false, hydrated: true, pinned: true });
    const state = new SelectiveSyncState(ad()); await state.load();
    const drive = driveObj();
    const spy = vi.spyOn(drive, 'createFile');
    const cm = new CreateManager({ index, drive, vault: vaultObj(), state });
    expect(await cm.handleCreate('dir/note.md', false)).toBe('skipped');
    expect(spy).not.toHaveBeenCalled();
  });

  it('creates a BINARY file on Drive when an image is created under a synced zone', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR_DRIVE'));
    const state = new SelectiveSyncState(ad()); await state.load();
    await state.setFolderFull('dir', [], [], true);
    const drive = driveObj();
    const buf = new Uint8Array([1, 2, 3]).buffer;
    const vault = vaultObj();
    vi.spyOn(vault, 'readBinary').mockResolvedValue(buf);
    const createBinaryFileSpy = vi.spyOn(drive, 'createBinaryFile').mockResolvedValue({ id: 'NEWIMG', headRevisionId: 'r1' });
    const cm = new CreateManager({ index, drive, vault, state });
    expect(await cm.handleCreate('dir/photo.png', false)).toBe('created');
    expect(createBinaryFileSpy).toHaveBeenCalledWith('DIR_DRIVE', 'photo.png', buf, 'image/png');
    expect(index.get('dir/photo.png')?.driveId).toBe('NEWIMG');
    expect(index.get('dir/photo.png')?.mimeType).toBe('image/png');
    expect(state.fileState('dir/photo.png')).toBe('checked');
  });

  it('reuses an existing Drive folder instead of creating a duplicate', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR_DRIVE'));
    const state = new SelectiveSyncState(ad()); await state.load();
    await state.setFolderFull('dir', [], [], true);
    const drive = driveObj();
    vi.spyOn(drive, 'children').mockResolvedValue([{ id: 'EXISTING_SUB', name: 'sub', mimeType: 'application/vnd.google-apps.folder', modifiedTime: 't' }]);
    const createSpy = vi.spyOn(drive, 'createDriveFolder');
    const cm = new CreateManager({ index, drive, vault: vaultObj(), state });
    expect(await cm.handleCreate('dir/sub', true)).toBe('created');
    expect(createSpy).not.toHaveBeenCalled();
    expect(index.get('dir/sub')?.driveId).toBe('EXISTING_SUB');
  });

  // ── Move / rename (handleRename) ──

  it('moves an UNTRACKED file into a synced zone → creates it on Drive', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR_DRIVE'));
    const state = new SelectiveSyncState(ad()); await state.load();
    await state.setFolderFull('dir', [], [], true);
    const drive = driveObj();
    vi.spyOn(drive, 'children').mockResolvedValue([]);
    const createFileSpy = vi.spyOn(drive, 'createFile').mockResolvedValue({ id: 'NEW', headRevisionId: 'r1' });
    const move = vi.spyOn(drive, 'moveFile');
    const cm = new CreateManager({ index, drive, vault: vaultObj('# hi'), state });
    // the file existed elsewhere (untracked) then is moved into dir/
    expect(await cm.handleRename('ailleurs/note.md', 'dir/note.md', false)).toBe('created');
    expect(createFileSpy).toHaveBeenCalledWith('DIR_DRIVE', 'note.md', '# hi');
    expect(move).not.toHaveBeenCalled(); // not a Drive move: it is a creation
    expect(index.get('dir/note.md')?.driveId).toBe('NEW');
    expect(state.fileState('dir/note.md')).toBe('checked');
  });

  it('moves an ALREADY tracked file → moveFile on Drive + reindexes the keys', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR_DRIVE'));
    await index.set('dir2', folderEntry('DIR2_DRIVE'));
    await index.set('dir/note.md', { driveId: 'FILE', mimeType: 'text/markdown', isFolder: false, hydrated: true, pinned: true });
    const state = new SelectiveSyncState(ad()); await state.load();
    await state.setFolderFull('dir', [], [], true);
    await state.setFolderFull('dir2', [], [], true); await state.setFileSynced('dir/note.md', true);
    const drive = driveObj();
    const move = vi.spyOn(drive, 'moveFile').mockResolvedValue(undefined);
    const cm = new CreateManager({ index, drive, vault: vaultObj(), state });
    expect(await cm.handleRename('dir/note.md', 'dir2/note.md', false)).toBe('created');
    expect(move).toHaveBeenCalledWith('FILE', { name: 'note.md', addParentId: 'DIR2_DRIVE' });
    // keys moved
    expect(index.get('dir/note.md')).toBeUndefined();
    expect(index.get('dir2/note.md')?.driveId).toBe('FILE');
    expect(state.isSynced('dir/note.md')).toBe(false);
    expect(state.isSynced('dir2/note.md')).toBe(true);
  });

  it('moves a tracked file OUT of any synced zone → stops tracking (stays on Drive)', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR_DRIVE'));
    await index.set('dir/note.md', { driveId: 'FILE', mimeType: 'text/markdown', isFolder: false, hydrated: true, pinned: true });
    const state = new SelectiveSyncState(ad()); await state.load(); await state.setFileSynced('dir/note.md', true);
    const drive = driveObj();
    const move = vi.spyOn(drive, 'moveFile');
    const cm = new CreateManager({ index, drive, vault: vaultObj(), state });
    expect(await cm.handleRename('dir/note.md', 'hors-zone/note.md', false)).toBe('skipped');
    expect(move).not.toHaveBeenCalled();
    expect(index.get('dir/note.md')).toBeUndefined(); // no longer tracked
    expect(state.isSynced('dir/note.md')).toBe(false);
  });

  // ── Upload of a "local-only" file (uploadLocal) ──

  it('uploadLocal pushes a local file under a provided Drive parent, with no tracked ancestor', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    const state = new SelectiveSyncState(ad()); await state.load();
    const drive = driveObj();
    vi.spyOn(drive, 'children').mockResolvedValue([]);
    const createFileSpy = vi.spyOn(drive, 'createFile').mockResolvedValue({ id: 'UP', headRevisionId: 'r1' });
    const cm = new CreateManager({ index, drive, vault: vaultObj('# contenu'), state });
    expect(await cm.uploadLocal('note.md', false, 'PARENT_ID')).toBe('created');
    expect(createFileSpy).toHaveBeenCalledWith('PARENT_ID', 'note.md', '# contenu');
    expect(index.get('note.md')?.driveId).toBe('UP');
    expect(state.fileState('note.md')).toBe('checked');
  });

  it('NFC: uploadLocal reuses an NFD Drive folder instead of creating a duplicate', async () => {
    const base = 'datées';
    const index = new MirrorIndex(ad()); await index.load();
    await index.set('dir', folderEntry('DIR_DRIVE'));
    const state = new SelectiveSyncState(ad()); await state.load();
    const drive = driveObj();
    vi.spyOn(drive, 'children').mockResolvedValue([{ id: 'EXISTING', name: base.normalize('NFD'), mimeType: 'application/vnd.google-apps.folder', modifiedTime: 't' }]);
    const createSpy = vi.spyOn(drive, 'createDriveFolder');
    const cm = new CreateManager({ index, drive, vault: vaultObj(), state });
    expect(await cm.uploadLocal(`dir/${base.normalize('NFC')}`, true, 'DIR_DRIVE')).toBe('created');
    expect(createSpy).not.toHaveBeenCalled(); // reuses the existing one, no duplicate
    expect(index.get(`dir/${base}`)?.driveId).toBe('EXISTING');
  });

  it('uploadLocal of a folder recursively uploads its local content', async () => {
    const index = new MirrorIndex(ad()); await index.load();
    const state = new SelectiveSyncState(ad()); await state.load();
    const drive = driveObj();
    vi.spyOn(drive, 'children').mockResolvedValue([]);
    const createDriveFolderSpy = vi.spyOn(drive, 'createDriveFolder').mockResolvedValue({ id: 'FOLDER_DRIVE' });
    const createFileSpy = vi.spyOn(drive, 'createFile').mockResolvedValue({ id: 'F', headRevisionId: 'r1' });
    const vault = vaultObj('# c');
    vi.spyOn(vault, 'listChildren').mockImplementation((p) => (p === 'dossier' ? [{ name: 'enfant.md', isFolder: false }] : []));
    const cm = new CreateManager({ index, drive, vault, state });
    expect(await cm.uploadLocal('dossier', true, 'PARENT')).toBe('created');
    expect(createDriveFolderSpy).toHaveBeenCalledWith('PARENT', 'dossier');
    expect(createFileSpy).toHaveBeenCalledWith('FOLDER_DRIVE', 'enfant.md', '# c');
    expect(index.get('dossier')?.driveId).toBe('FOLDER_DRIVE');
    expect(index.get('dossier/enfant.md')?.driveId).toBe('F');
  });
});


describe('ambiguous Drive identities', () => {
  it.each([true, false])('refuses duplicate children (folder=%s) without selecting the first ID', async isFolder => {
    const index = new MirrorIndex(ad()); await index.load();
    const state = new SelectiveSyncState(ad()); await state.load();
    const drive = driveObj();
    vi.spyOn(drive, 'children').mockResolvedValue(['A', 'B'].map(id => ({ id, name: isFolder ? 'dir' : 'note.md',
      mimeType: isFolder ? 'application/vnd.google-apps.folder' : 'text/markdown', modifiedTime: 't' })));
    const create = new CreateManager({ index, state, drive, vault: vaultObj(), rootId: () => 'ROOT', autoUpload: () => true });
    await expect(create.handleCreate(isFolder ? 'dir' : 'note.md', isFolder)).rejects.toThrow(/ambiguous|duplicate/i);
    expect(index.paths()).toEqual([]);
  });
});

describe('independent devices creating the same path', () => {
  it.each([false, true])('reports the resulting ambiguity without replacing either device identity (folder=%s)', async isFolder => {
    let reads = 0; let release!: () => void;
    const bothRead = new Promise<void>(resolve => { release = resolve; });
    const remote: { id: string; name: string; mimeType: string; modifiedTime: string }[] = [];
    const clients = await Promise.all(['A', 'B'].map(async id => {
      const drive = driveObj();
      vi.spyOn(drive, 'children').mockImplementation(async parent => {
        if (reads < 2 && parent === 'ROOT') {
          if (++reads === 2) release();
          await bothRead; return []; // both check absence before either creates
        }
        return parent === 'ROOT' ? remote : [];
      });
      const create = async (_parent: string, name: string) => {
        remote.push({ id, name, mimeType: isFolder ? 'application/vnd.google-apps.folder' : 'text/markdown', modifiedTime: 't' });
        return { id };
      };
      vi.spyOn(drive, 'createFile').mockImplementation(create);
      vi.spyOn(drive, 'createDriveFolder').mockImplementation(create);
      const index = new MirrorIndex(ad()); await index.load();
      const state = new SelectiveSyncState(ad()); await state.load();
      return { drive, index, create: new CreateManager({ drive, index, state, vault: vaultObj(id), rootId: () => 'ROOT', autoUpload: () => true }) };
    }));
    const path = isFolder ? 'dir' : 'note.md';
    await Promise.all(clients.map(client => client.create.handleCreate(path, isFolder)));
    expect(remote.map(file => file.id).sort()).toEqual(['A', 'B']);
    for (const [i, client] of clients.entries()) {
      await expect(client.drive.subtree('ROOT')).rejects.toThrow('Ambiguous Drive path');
      expect(client.index.get(path)?.driveId).toBe(i === 0 ? 'A' : 'B');
    }
  });
});
