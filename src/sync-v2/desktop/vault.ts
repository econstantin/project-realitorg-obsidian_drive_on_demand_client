import * as fs from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { NativeHost } from './native-host';
import { included, safeName, type LocalMetadata, type VaultApi } from '../model';
import type { ContentReference } from '../artifacts';
import { FileArtifacts } from './artifacts';

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
/** Device filesystem access for the desktop lab. Fresh reads bypass Obsidian caches.
 * Existing replacements fail closed: no host/external-writer CAS is assumed.
 * New files are fsynced in excluded staging and published with exclusive link(). */
export class DesktopVault implements VaultApi {
  artifacts!: FileArtifacts;
  private constructor(readonly base: string, readonly configDir: string, private staging: string, readonly host: NativeHost) {}
  static async open(basePath: string, configDir: string, helper: string): Promise<DesktopVault> {
    if (!configDir || !configDir.split('/').every(safeName)) throw new Error('Invalid configuration path');
    const base = await fs.realpath(basePath);
    const instance = new DesktopVault(base, configDir, '', await NativeHost.open(base, helper));
    instance.staging = `${configDir}/plugins/drive-on-demand-v2-lab/staging`;
    await instance.privateDirectory(instance.staging);
    instance.artifacts = await FileArtifacts.open(instance.host, `${configDir}/plugins/drive-on-demand-v2-lab/artifacts`);
    return instance;
  }
  async privateDirectory(relative: string): Promise<string> {
    if (!relative.split('/').every(safeName)) throw new Error('Invalid private directory');
    const result = await this.host.execute('directory', relative);
    if (result.code !== 0) throw new Error('Unsafe private directory');
    return join(this.base, ...relative.split('/'));
  }
  private async target(path: string, createParents = false): Promise<string> {
    if (!included(path, this.configDir)) throw new Error('Excluded or unsafe vault path');
    const target = resolve(this.base, ...path.split('/'));
    if (!target.startsWith(this.base + sep)) throw new Error('Vault path escaped its root');
    let current = this.base;
    for (const segment of path.split('/').slice(0, -1)) {
      current = join(current, segment);
      if (createParents) {
        try { await fs.mkdir(current); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      const metadata = await fs.lstat(current);
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new Error('Unsafe vault ancestor');
    }
    try { if ((await fs.lstat(target)).isSymbolicLink()) throw new Error('Symlink vault target refused'); }
    catch (error) { if (!missing(error)) throw error; }
    return target;
  }
  async list(): Promise<LocalMetadata[]> {
    const result: LocalMetadata[] = [];
    const walk = async (relative: string): Promise<void> => {
      let entries;
      try { entries = await fs.readdir(join(this.base, relative), { withFileTypes: true }); }
      catch (error) { if (!relative) throw error; result.push({ path: relative, size: 0, mtime: 0, error: 'Cannot list this device folder' }); return; }
      for (const entry of entries) {
        const path = relative ? `${relative}/${entry.name}` : entry.name;
        if (!included(path, this.configDir)) continue;
        if (entry.isSymbolicLink()) { result.push({ path, size: 0, mtime: 0, error: 'Symlink content is unsupported; device file preserved' }); continue; }
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile()) {
          try { const metadata = await this.stat(path); if (metadata) result.push(metadata); }
          catch { result.push({ path, size: 0, mtime: 0, error: 'Cannot inspect this device file safely' }); }
        }
      }
    };
    await walk(''); return result;
  }
  async stat(path: string): Promise<LocalMetadata | undefined> {
    try {
      const metadata = await fs.stat(await this.target(path));
      return metadata.isFile() ? { path, size: metadata.size, mtime: metadata.mtimeMs } : undefined;
    } catch (error) { if (missing(error)) return undefined; throw error; }
  }
  async read(path: string): Promise<Uint8Array | undefined> {
    if (!included(path, this.configDir)) throw new Error('Excluded or unsafe vault path');
    const result = await this.host.execute('read', path);
    if (result.code === 3) return undefined;
    if (result.code !== 0) throw new Error('Unsafe or unavailable vault read');
    return result.bytes;
  }
  async capture(path: string): Promise<ContentReference | undefined> {
    if (!await this.stat(path)) return undefined;
    return this.artifacts.snapshot(path);
  }
  async currentFingerprint(path: string): Promise<string | null> {
    const content = await this.capture(path); if (!content) return null;
    try { return content.fingerprint; } finally { await this.artifacts.remove(content); }
  }
  async install(path: string, expected: string | null, content: ContentReference | Uint8Array): Promise<boolean> {
    if (!included(path, this.configDir)) throw new Error('Excluded or unsafe vault path');
    if (expected !== null) return false;
    const ref = ArrayBuffer.isView(content) ? await this.artifacts.put(content) : content;
    await this.artifacts.verify(ref);
    const result = await this.host.execute('publish-artifact', path, undefined, [this.artifacts.path(ref)]);
    if (result.code === 5) return false;
    if (result.code !== 0) throw new Error('Unsafe publication ancestor or filesystem failure');
    return true;
  }
}
