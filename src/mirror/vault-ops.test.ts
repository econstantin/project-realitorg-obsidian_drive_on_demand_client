import { describe, it, expect, beforeEach, vi } from 'vitest';
// 'obsidian' is aliased to a minimal stub (see vitest.config.ts). The critical
// behavior reproduced here: the high-level Vault API (getAbstractFileByPath, create,
// modify, createFolder) is BLIND to paths with a segment starting with '.'
// (dotfiles/dotfolders), whereas the low-level vault.adapter does see them.
import { TFile, TFolder } from 'obsidian';
import { ObsidianVaultOps, isDotPath } from './vault-ops';

/** Fake Obsidian Vault: the `disk` store (adapter) sees everything; the high-level Vault view
 *  (`tracked`) deliberately ignores dotted paths — like the real Obsidian. */
const mkFile = (p: string): TFile => Object.assign(new TFile(), { path: p });
const mkFolder = (p: string): TFolder => Object.assign(new TFolder(), { path: p, children: [] });

function fakeObsidian() {
  const disk = new Map<string, string | ArrayBuffer>(); // what vault.adapter sees
  const tracked = new Map<string, TFile | TFolder>(); // what the Vault API indexes (never dotpaths)

  const adapter = {
    exists: async (p: string) => disk.has(p),
    read: async (p: string) => {
      const v = disk.get(p);
      if (typeof v !== 'string') throw new Error(`ENOENT ${p}`);
      return v;
    },
    readBinary: async (p: string) => {
      const v = disk.get(p);
      if (!(v instanceof ArrayBuffer)) throw new Error(`ENOENT ${p}`);
      return v;
    },
    write: async (p: string, data: string) => { disk.set(p, data); },
    writeBinary: async (p: string, data: ArrayBuffer) => { disk.set(p, data); },
    remove: async (p: string) => { disk.delete(p); },
    mkdir: async (_p: string) => {},
    list: async (p: string) => {
      const prefix = p.endsWith('/') ? p : `${p}/`;
      const files: string[] = [];
      const folders = new Set<string>();
      for (const k of disk.keys()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (rest.includes('/')) folders.add(prefix + rest.split('/')[0]);
        else files.push(k);
      }
      return { files, folders: [...folders] };
    },
    trashLocal: async (p: string) => { disk.delete(p); },
  };

  const vault = {
    adapter,
    getAbstractFileByPath: (p: string) => tracked.get(p) ?? null,
    create: async (p: string, data: string) => {
      if (disk.has(p)) throw new Error('File already exists.');
      disk.set(p, data);
      const f = mkFile(p);
      if (!isDotPath(p)) tracked.set(p, f); // Obsidian never indexes a dotpath
      return f;
    },
    createBinary: async (p: string, data: ArrayBuffer) => {
      if (disk.has(p)) throw new Error('File already exists.');
      disk.set(p, data);
      const f = mkFile(p);
      if (!isDotPath(p)) tracked.set(p, f);
      return f;
    },
    createFolder: async (p: string) => {
      if (disk.has('DIR:' + p)) throw new Error('Folder already exists.');
      const parent = p.split('/').slice(0, -1).join('/');
      if (parent && !isDotPath(p) && !tracked.has(parent)) throw new Error(`ENOENT parent ${parent}`);
      disk.set('DIR:' + p, '');
      if (!isDotPath(p)) tracked.set(p, mkFolder(p));
    },
    modify: async (f: TFile, data: string) => { disk.set(f.path, data); },
    modifyBinary: async (f: TFile, data: ArrayBuffer) => { disk.set(f.path, data); },
    read: async (f: TFile) => disk.get(f.path) as string,
    readBinary: async (f: TFile) => disk.get(f.path) as ArrayBuffer,
    rename: async (f: TFile | TFolder, np: string) => {
      const parent = np.split('/').slice(0, -1).join('/');
      if (parent && !tracked.has(parent)) throw new Error(`ENOENT parent ${parent}`);
      tracked.delete(f.path);
      f.path = np;
      tracked.set(np, f);
    },
    delete: async (f: TFile | TFolder) => { disk.delete(f.path); tracked.delete(f.path); },
    trash: async (f: TFile | TFolder) => { disk.delete(f.path); tracked.delete(f.path); },
  };

  return { vault, disk, tracked, adapter };
}

it('leaves a folder containing hidden files in place and uses vault trash for empty cleanup', async () => {
  const { vault, disk, adapter, tracked } = fakeObsidian();
  const trashByPreference = vi.fn(async () => {});
  const localTrash = vi.spyOn(adapter, 'trashLocal');
  const ops = new ObsidianVaultOps(vault as never, trashByPreference);
  disk.set('dir', '');
  tracked.set('dir', mkFolder('dir'));
  disk.set('dir/.private', 'local content');
  expect(ops.isEmptyFolder('dir')).toBe(true); // only the adapter sees the hidden entry
  expect(await ops.trashEmptyFolderToVault('dir', () => {})).toBe(false);
  expect(localTrash).not.toHaveBeenCalled();
  expect(disk.get('dir/.private')).toBe('local content');
  disk.delete('dir/.private');
  expect(await ops.trashEmptyFolderToVault('dir', () => {})).toBe(true);
  expect(localTrash).toHaveBeenCalledWith('dir');
  expect(trashByPreference).not.toHaveBeenCalled();
});

describe('isDotPath', () => {
  it('detects a dotted file at the root', () => {
    expect(isDotPath('.leplan')).toBe(true);
  });
  it('detects a dotted file in a regular folder', () => {
    expect(isDotPath('MonPlan/.leplan')).toBe(true);
  });
  it('detects a dotted folder segment', () => {
    expect(isDotPath('.config/settings.md')).toBe(true);
  });
  it('rejects a path without a dotted segment', () => {
    expect(isDotPath('MonPlan/note.md')).toBe(false);
    expect(isDotPath('dossier/sous/fichier.txt')).toBe(false);
  });
});

describe('ObsidianVaultOps — dotfile support (via adapter)', () => {
  let fake: ReturnType<typeof fakeObsidian>;
  let ops: ObsidianVaultOps;
  beforeEach(() => {
    fake = fakeObsidian();
    ops = new ObsidianVaultOps(fake.vault as never, (f) => fake.vault.trash(f as never));
  });

  it('createStub then writeText on a dotfile NEVER throws "File already exists"', async () => {
    // Reproduces exactly the materialize→hydrate sequence that used to crash.
    await ops.createStub('MonPlan/.leplan');
    await expect(ops.writeText('MonPlan/.leplan', '{"solde":100}')).resolves.toBeUndefined();
    expect(fake.disk.get('MonPlan/.leplan')).toBe('{"solde":100}');
  });

  it('exists() sees a dotfile present on disk (adapter), despite the blind Vault API', async () => {
    fake.disk.set('MonPlan/.leplan', 'x');
    expect(await ops.exists('MonPlan/.leplan')).toBe(true);
    expect(await ops.exists('MonPlan/.absent')).toBe(false);
  });

  it('createStub does not truncate an existing dotfile', async () => {
    fake.disk.set('MonPlan/.leplan', 'contenu existant');
    await ops.createStub('MonPlan/.leplan');
    expect(fake.disk.get('MonPlan/.leplan')).toBe('contenu existant');
  });

  it('readText / remove work on a dotfile', async () => {
    fake.disk.set('MonPlan/.leplan', 'lu');
    expect(await ops.readText('MonPlan/.leplan')).toBe('lu');
    await ops.remove('MonPlan/.leplan');
    expect(await ops.exists('MonPlan/.leplan')).toBe(false);
  });

  it('writeBinary on a dotfile goes through the adapter without collision', async () => {
    const buf = new Uint8Array([1, 2, 3]).buffer;
    await ops.createStub('MonPlan/.cache');
    await expect(ops.writeBinary('MonPlan/.cache', buf)).resolves.toBeUndefined();
    expect(fake.disk.get('MonPlan/.cache')).toBe(buf);
  });

  it('normal path: unchanged behavior (goes through the Vault API, indexed)', async () => {
    await ops.writeText('MonPlan/note.md', '# hi');
    expect(fake.tracked.has('MonPlan/note.md')).toBe(true); // indexed by Obsidian
    expect(await ops.exists('MonPlan/note.md')).toBe(true);
    expect(await ops.readText('MonPlan/note.md')).toBe('# hi');
  });
});

describe('ObsidianVaultOps — rejects any path traversal (security)', () => {
  // A malicious/malformed Drive name ('..' or containing '/../') must NEVER
  // reach vault.adapter (write outside the vault) nor the Vault API — whatever
  // method is called. isIgnored() upstream should already block these paths, but
  // VaultOps also rejects as a second barrier (defense in depth).
  let fake: ReturnType<typeof fakeObsidian>;
  let ops: ObsidianVaultOps;
  beforeEach(() => {
    fake = fakeObsidian();
    ops = new ObsidianVaultOps(fake.vault as never, (f) => fake.vault.trash(f as never));
  });

  const UNSAFE_PATHS = ['../../etc/passwd', 'dossier/../../../etc/passwd', 'dossier/..', 'dossier/./x'];

  it.each(UNSAFE_PATHS)('writeText rejects %s without ever writing', async (p) => {
    await expect(ops.writeText(p, 'malicious')).rejects.toThrow();
    expect(fake.disk.size).toBe(0);
  });

  it.each(UNSAFE_PATHS)('createStub rejects %s without ever writing', async (p) => {
    await expect(ops.createStub(p)).rejects.toThrow();
    expect(fake.disk.size).toBe(0);
  });

  it.each(UNSAFE_PATHS)('writeBinary rejects %s without ever writing', async (p) => {
    await expect(ops.writeBinary(p, new ArrayBuffer(0))).rejects.toThrow();
    expect(fake.disk.size).toBe(0);
  });

  it.each(UNSAFE_PATHS)('remove rejette %s', async (p) => {
    await expect(ops.remove(p)).rejects.toThrow();
  });

  it.each(UNSAFE_PATHS)('exists rejette %s', async (p) => {
    await expect(ops.exists(p)).rejects.toThrow();
  });

  it.each(UNSAFE_PATHS)('createFolder rejette %s', async (p) => {
    await expect(ops.createFolder(p)).rejects.toThrow();
  });
});

describe('listDir — dotted folders (regression: "0 files uploaded")', () => {
  it('sees the contents of .obsidian, where listChildren is blind', async () => {
    const { vault, disk } = fakeObsidian();
    disk.set('.obsidian/app.json', '{}');
    disk.set('.obsidian/plugins/dataview/data.json', '{}');
    const ops = new ObsidianVaultOps(vault as never, async () => {}, () => {});

    // the Vault API does not index dotpaths → blind
    expect(ops.listChildren('.obsidian')).toEqual([]);

    // listDir goes through vault.adapter → sees everything
    const kids = await ops.listDir('.obsidian');
    expect(kids).toContainEqual({ name: 'app.json', isFolder: false });
    expect(kids).toContainEqual({ name: 'plugins', isFolder: true });
  });

  it('returns an empty list if the folder does not exist', async () => {
    const { vault } = fakeObsidian();
    const ops = new ObsidianVaultOps(vault as never, async () => {}, () => {});
    expect(await ops.listDir('.obsidian')).toEqual([]);
  });
});

describe('ObsidianVaultOps — deletions made by the plugin', () => {
  it('remove and trashToVault mark the path before deleting; trashToVault forces the vault .trash', async () => {
    const fake = fakeObsidian();
    const marked: string[] = [];
    const trashFile = vi.fn(async () => {});
    const trashLocal = vi.spyOn(fake.adapter, 'trashLocal');
    const ops = new ObsidianVaultOps(fake.vault as never, trashFile, undefined, (p) => marked.push(p));
    await ops.writeText('a.md', 'x');
    await ops.writeText('b.md', 'y');
    await ops.remove('a.md');
    expect(trashFile).toHaveBeenCalledTimes(1); // user's preference
    await ops.trashToVault('b.md');
    expect(trashLocal).toHaveBeenCalledWith('b.md');
    expect(marked).toEqual(['a.md', 'b.md']);
  });
});

describe('ObsidianVaultOps.rename', () => {
  it('moves a file into folders that do not exist yet, creating each level, and finds NFD names', async () => {
    const fake = fakeObsidian();
    const ops = new ObsidianVaultOps(fake.vault as never, (f) => fake.vault.trash(f as never));
    const nfd = 'a/e\u0301te\u0301.md';
    fake.tracked.set('a', mkFolder('a'));
    fake.tracked.set(nfd, mkFile(nfd));
    await ops.rename('a/été.md'.normalize('NFC'), 'x/y/z/été.md');
    expect(fake.tracked.has('x/y')).toBe(true);
    expect(fake.tracked.has('x/y/z/été.md')).toBe(true);
    expect(fake.tracked.has(nfd)).toBe(false);
  });
});


it('rechecks remote-removal safety after the adapter existence request settles', async () => {
  const { RemoteChangeSync } = await import('../panel/remote-change-sync');
  const { MirrorIndex } = await import('./mirror-index');
  const { SelectiveSyncState } = await import('../panel/selective-sync-state');
  const { hashContent } = await import('../util/content-hash');
  const adapter = () => { let data: Record<string, unknown> = {}; return { load: async () => data, save: async (d: Record<string, unknown>) => { data = d; } }; };
  const fake = fakeObsidian(); const marked = vi.fn();
  const ops = new ObsidianVaultOps(fake.vault as never, async () => {}, undefined, marked);
  await ops.writeText('note.md', 'base');
  const index = new MirrorIndex(adapter()); await index.load();
  await index.set('note.md', { driveId: 'FILE', mimeType: 'text/plain', isFolder: false,
    hydrated: true, pinned: true, syncedHash: hashContent('base') });
  const state = new SelectiveSyncState(adapter()); await state.load(); await state.setFileSynced('note.md', true);
  let pending = false;
  vi.spyOn(fake.adapter, 'exists').mockImplementation(async () => {
    fake.disk.set('note.md', 'edited during existence check'); pending = true; return true;
  });
  const trash = vi.spyOn(fake.adapter, 'trashLocal');
  const sync = new RemoteChangeSync({ index, state, vault: ops, hasPendingPush: () => pending,
    rootId: () => 'ROOT', adapter: adapter(), pull: { refreshFile: async () => {} },
    drive: { fileStatus: async () => ({ gone: true }), getRootFolderId: async () => 'ROOT',
      getStartPageToken: async () => 'token', listChanges: async () => ({ changes: [] }) } });
  await expect(sync.reconcileOrphans(['note.md'])).rejects.toThrow('Deletion conflict');
  expect(trash).not.toHaveBeenCalled(); expect(marked).not.toHaveBeenCalled();
  expect(fake.disk.get('note.md')).toBe('edited during existence check'); expect(index.has('note.md')).toBe(true);
});

it('evicts local file bytes without trash and marks removal before the delete event', async () => {
  const f = fakeObsidian();
  await f.vault.create('attachment.pdf', 'bytes');
  const marked: string[] = [];
  const trash = vi.fn(async () => {});
  const deleted = vi.spyOn(f.vault, 'delete').mockImplementation(async file => {
    expect(marked).toEqual(['attachment.pdf']);
    f.disk.delete(file.path); f.tracked.delete(file.path);
  });
  const ops = new ObsidianVaultOps(f.vault as never, trash, undefined, path => marked.push(path));
  await ops.evictFile('attachment.pdf');
  expect(deleted).toHaveBeenCalledTimes(1);
  expect(f.disk.has('attachment.pdf')).toBe(false);
  expect(trash).not.toHaveBeenCalled();
  await f.vault.createFolder('folder');
  await expect(ops.evictFile('folder')).rejects.toThrow('Cannot evict a folder');
  await expect(ops.evictFile('../escape')).rejects.toThrow('Unsafe path');
});
