import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { VaultSettingsSync, type VsDrive, type VsVault } from './vault-settings';
import { setSyncVaultSettings, setConfigDir } from './tree-mirror';
import { ObsidianVaultOps } from './vault-ops';

// In Obsidian, the plugin reads this folder from Vault#configDir on load.
setConfigDir('.obsidian');

const FOLDER = 'application/vnd.google-apps.folder';

/** In-memory local vault: path -> content (folders have the value null). */
function fakeVault(files: Record<string, string | null>): VsVault & { files: Record<string, string | null> } {
  return {
    files,
    async listDir(path) {
      const prefix = path ? `${path}/` : '';
      const seen = new Map<string, boolean>();
      for (const p of Object.keys(files)) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (!rest) continue;
        const name = rest.split('/')[0];
        const isFolder = rest.includes('/') || files[`${prefix}${name}`] === null;
        if (!seen.has(name)) seen.set(name, isFolder);
      }
      return [...seen].map(([name, isFolder]) => ({ name, isFolder }));
    },
    async exists(p) { return p in files; },
    async readText(p) { return files[p] ?? ''; },
    async writeText(p, d) { files[p] = d; },
    async createFolder(p) { if (!(p in files)) files[p] = null; },
  };
}

/** In-memory Drive: id -> {name, mimeType, parent, content}. */
function fakeDrive(seed: { id: string; name: string; parent: string; folder?: boolean; content?: string }[] = []) {
  const nodes = new Map(seed.map((n) => [n.id, { ...n }]));
  let seq = 0;
  const drive: VsDrive = {
    async children(folderId) {
      return [...nodes.values()].filter((n) => n.parent === folderId)
        .map((n) => ({ id: n.id, name: n.name, mimeType: n.folder ? FOLDER : 'text/plain' }));
    },
    async createDriveFolder(parentId, name) {
      const id = `f${++seq}`; nodes.set(id, { id, name, parent: parentId, folder: true }); return { id };
    },
    async createFile(parentId, name, content) {
      const id = `n${++seq}`; nodes.set(id, { id, name, parent: parentId, content }); return { id };
    },
    async updateText(fileId, content) { const n = nodes.get(fileId); if (n) n.content = content; },
    async readText(fileId) { return nodes.get(fileId)?.content ?? ''; },
  };
  return { drive, nodes };
}

beforeEach(() => setSyncVaultSettings(false));
afterEach(() => setSyncVaultSettings(false));

describe('VaultSettingsSync.push (local → Drive)', () => {
  it('creates .obsidian and its files when nothing exists on Drive', async () => {
    const vault = fakeVault({ '.obsidian': null, '.obsidian/app.json': '{"a":1}' });
    const { drive, nodes } = fakeDrive();
    const res = await new VaultSettingsSync(vault, drive).push('ROOT');
    expect(res.created).toBe(1);
    expect([...nodes.values()].some((n) => n.name === '.obsidian' && n.folder)).toBe(true);
    expect([...nodes.values()].find((n) => n.name === 'app.json')?.content).toBe('{"a":1}');
  });

  it('UPDATES an already present file instead of skipping it (the bug to avoid)', async () => {
    const vault = fakeVault({ '.obsidian': null, '.obsidian/app.json': 'NOUVEAU' });
    const { drive, nodes } = fakeDrive([
      { id: 'D', name: '.obsidian', parent: 'ROOT', folder: true },
      { id: 'A', name: 'app.json', parent: 'D', content: 'ANCIEN' },
    ]);
    const res = await new VaultSettingsSync(vault, drive).push('ROOT');
    expect(res.updated).toBe(1);
    expect(res.created).toBe(0);
    expect(nodes.get('A')?.content).toBe('NOUVEAU');
    // no duplicate folder
    expect([...nodes.values()].filter((n) => n.name === '.obsidian').length).toBe(1);
  });

  it('NEVER sends the drive-on-demand settings nor workspace.json', async () => {
    const vault = fakeVault({
      '.obsidian': null,
      '.obsidian/app.json': 'ok',
      '.obsidian/workspace.json': 'layout',
      '.obsidian/plugins': null,
      '.obsidian/plugins/drive-on-demand': null,
      '.obsidian/plugins/drive-on-demand/data.json': 'TOKEN_SECRET',
      '.obsidian/plugins/dataview': null,
      '.obsidian/plugins/dataview/data.json': 'dataview settings',
    });
    const { drive, nodes } = fakeDrive();
    await new VaultSettingsSync(vault, drive).push('ROOT');
    const names = [...nodes.values()].map((n) => n.name);
    const contents = [...nodes.values()].map((n) => n.content);
    expect(contents).not.toContain('TOKEN_SECRET');
    expect(names).not.toContain('workspace.json');
    expect(names).not.toContain('drive-on-demand');
    expect(contents).toContain('dataview settings'); // other plugins go through
  });
});

describe('VaultSettingsSync.pull (Drive → local)', () => {
  it('returns "absent" if there is no .obsidian on Drive', async () => {
    const vault = fakeVault({ '.obsidian': null });
    const { drive } = fakeDrive();
    expect(await new VaultSettingsSync(vault, drive).pull('ROOT')).toBe('absent');
  });

  it('OVERWRITES the local file with the Drive version', async () => {
    const vault = fakeVault({ '.obsidian': null, '.obsidian/app.json': 'LOCAL' });
    const { drive } = fakeDrive([
      { id: 'D', name: '.obsidian', parent: 'ROOT', folder: true },
      { id: 'A', name: 'app.json', parent: 'D', content: 'DISTANT' },
    ]);
    const res = await new VaultSettingsSync(vault, drive).pull('ROOT');
    expect(res).toEqual({ pulled: 1 });
    expect(vault.files['.obsidian/app.json']).toBe('DISTANT');
  });

  it('NEVER overwrites the local drive-on-demand settings', async () => {
    const vault = fakeVault({ '.obsidian': null, '.obsidian/plugins/drive-on-demand/data.json': 'MON_TOKEN' });
    const { drive } = fakeDrive([
      { id: 'D', name: '.obsidian', parent: 'ROOT', folder: true },
      { id: 'P', name: 'plugins', parent: 'D', folder: true },
      { id: 'X', name: 'drive-on-demand', parent: 'P', folder: true },
      { id: 'Z', name: 'data.json', parent: 'X', content: 'TOKEN_DE_LAUTRE_APPAREIL' },
    ]);
    await new VaultSettingsSync(vault, drive).pull('ROOT');
    expect(vault.files['.obsidian/plugins/drive-on-demand/data.json']).toBe('MON_TOKEN');
  });

  it.each(['drive-on-demand', 'google-drive-fod'])('does not read or overwrite %s through a remote backslash alias', async (pluginId) => {
    const files: Record<string, string> = {
      [`.obsidian/plugins/${pluginId}/data.json`]: 'LOCAL_CREDENTIAL_MARKER',
      [`.obsidian/plugins/${pluginId}/main.js`]: 'LOCAL_CODE_MARKER',
    };
    const adapter = {
      exists: async (p: string) => p in files,
      mkdir: async (_p: string) => {},
      write: vi.fn(async (p: string, content: string) => { files[p] = content; }),
    };
    // Use the production disk adapter so normalization happens after exclusions,
    // just as it does in Obsidian. The fixture strings are not real credentials.
    const vault = new ObsidianVaultOps({ adapter } as never, async () => {});
    const { drive } = fakeDrive([
      { id: 'D', name: '.obsidian', parent: 'ROOT', folder: true },
      { id: 'P', name: `plugins\\${pluginId}`, parent: 'D', folder: true },
      { id: 'T', name: 'data.json', parent: 'P', content: 'REMOTE_CREDENTIAL_MARKER' },
      { id: 'J', name: 'main.js', parent: 'P', content: 'REMOTE_CODE_MARKER' },
      { id: 'A', name: 'app.json', parent: 'D', content: 'REMOTE_SETTINGS' },
    ]);
    const read = vi.spyOn(drive, 'readText');
    expect(await new VaultSettingsSync(vault, drive).pull('ROOT')).toEqual({ pulled: 1 });
    expect(files[`.obsidian/plugins/${pluginId}/data.json`]).toBe('LOCAL_CREDENTIAL_MARKER');
    expect(files[`.obsidian/plugins/${pluginId}/main.js`]).toBe('LOCAL_CODE_MARKER');
    expect(adapter.write).toHaveBeenCalledTimes(1);
    expect(adapter.write).toHaveBeenCalledWith('.obsidian/app.json', 'REMOTE_SETTINGS');
    expect(read).not.toHaveBeenCalledWith('T');
    expect(read).not.toHaveBeenCalledWith('J');
  });

  it('restores the option state afterwards (no leak of the global flag)', async () => {
    const vault = fakeVault({ '.obsidian': null });
    const { drive } = fakeDrive();
    await new VaultSettingsSync(vault, drive).pull('ROOT');
    // outside the operation, .obsidian must stay ignored
    const { isIgnored } = await import('./tree-mirror');
    expect(isIgnored('.obsidian/app.json')).toBe(true);
  });
});

describe('pull — must NEVER disable the plugins that enable recovery', () => {
  it('keeps BRAT and Drive on Demand even if absent from the Drive version', async () => {
    const vault = fakeVault({
      '.obsidian': null,
      '.obsidian/community-plugins.json': '["obsidian42-brat","drive-on-demand","dataview"]',
    });
    const { drive } = fakeDrive([
      { id: 'D', name: '.obsidian', parent: 'ROOT', folder: true },
      { id: 'C', name: 'community-plugins.json', parent: 'D', content: '["dataview","templater"]' },
    ]);
    await new VaultSettingsSync(vault, drive).pull('ROOT');
    const merged = JSON.parse(vault.files['.obsidian/community-plugins.json'] as string) as string[];
    expect(merged).toContain('obsidian42-brat');   // otherwise no more updates
    expect(merged).toContain('drive-on-demand');   // otherwise no way to pull again
    expect(merged).toContain('templater');         // remote additions go through
  });

  it('invalid remote JSON → keeps the local list intact', async () => {
    const vault = fakeVault({
      '.obsidian': null,
      '.obsidian/community-plugins.json': '["obsidian42-brat"]',
    });
    const { drive } = fakeDrive([
      { id: 'D', name: '.obsidian', parent: 'ROOT', folder: true },
      { id: 'C', name: 'community-plugins.json', parent: 'D', content: 'pas du json' },
    ]);
    await new VaultSettingsSync(vault, drive).pull('ROOT');
    expect(vault.files['.obsidian/community-plugins.json']).toBe('["obsidian42-brat"]');
  });
});

describe('progress and cancellation', () => {
  it('push reports progress that goes up to the total', async () => {
    const vault = fakeVault({ '.obsidian': null, '.obsidian/a.json': '1', '.obsidian/b.json': '2' });
    const { drive } = fakeDrive();
    const seen: string[] = [];
    await new VaultSettingsSync(vault, drive).push('ROOT', (d, t) => seen.push(`${d}/${t}`));
    expect(seen[0]).toBe('0/2');            // total known BEFORE transferring
    expect(seen[seen.length - 1]).toBe('2/2');
  });

  it('pull reports progress that goes up to the total', async () => {
    const vault = fakeVault({ '.obsidian': null });
    const { drive } = fakeDrive([
      { id: 'D', name: '.obsidian', parent: 'ROOT', folder: true },
      { id: 'A', name: 'a.json', parent: 'D', content: '1' },
      { id: 'B', name: 'b.json', parent: 'D', content: '2' },
    ]);
    const seen: string[] = [];
    await new VaultSettingsSync(vault, drive).pull('ROOT', (d, t) => seen.push(`${d}/${t}`));
    expect(seen[0]).toBe('0/2');
    expect(seen[seen.length - 1]).toBe('2/2');
  });

  it('cancellation in progress: the transfer stops and the remaining files are not written', async () => {
    const { CancelToken, isCancelledError } = await import('../util/cancel-token');
    const vault = fakeVault({ '.obsidian': null });
    const { drive } = fakeDrive([
      { id: 'D', name: '.obsidian', parent: 'ROOT', folder: true },
      { id: 'A', name: 'a.json', parent: 'D', content: '1' },
      { id: 'B', name: 'b.json', parent: 'D', content: '2' },
    ]);
    const token = new CancelToken();
    const err = await new VaultSettingsSync(vault, drive)
      .pull('ROOT', (done) => { if (done === 1) token.cancel(); }, token)
      .catch((e: unknown) => e);
    expect(isCancelledError(err)).toBe(true);
    expect(vault.files['.obsidian/a.json']).toBe('1');       // the first one went through
    expect(vault.files['.obsidian/b.json']).toBeUndefined(); // the second one did not
  });
});
