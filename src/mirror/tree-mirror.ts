import { normalizePath } from 'obsidian';
import { assertUniqueDrivePaths, type DriveNode } from '../drive/drive-client';
import type { MirrorIndex, MirrorEntry } from './mirror-index';

export interface VaultOps {
  exists(path: string): Promise<boolean>;
  createFolder(path: string): Promise<void>;
  createStub(path: string): Promise<void>;
  /** Create a new text file and fail on a local collision. */
  createText?(path: string, text: string): Promise<void>;
  writeText(path: string, data: string): Promise<void>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  readText(path: string): Promise<string>;
  readBinary(path: string): Promise<ArrayBuffer>;
  remove(path: string): Promise<void>;
  /** Renames/moves a local file or folder (mirrors a Drive rename/move). */
  rename(oldPath: string, newPath: string): Promise<void>;
  isEmptyFolder(path: string): boolean;
  /** Immediate local children of a vault folder (`''` = root). Synchronous (in-memory
   *  Obsidian index). Used to spot files present locally but not on Drive. */
  listChildren(path: string): { name: string; isFolder: boolean }[];
}

/** True if a path segment is a directory traversal ('.', '..') or empty,
 *  using either separator accepted by Obsidian's normalizePath.
 *  A Drive name (controlled by the connected account or any collaborator sharing
 *  a file there) may contain '..' or '/' without restriction — unfiltered, such a path
 *  could cause a file OUTSIDE the vault to be written/read/deleted. */
export function hasUnsafeSegment(path: string): boolean {
  return path.split(/[\\/]/).some((seg) => seg === '.' || seg === '..' || seg === '');
}

/** The vault's configuration folder (`Vault#configDir`): `.obsidian` by default, but
 *  the user may rename it. Set when the plugin loads; empty before, and then
 *  nothing is treated as configuration. */
let configDir = '';

export function setConfigDir(dir: string): void {
  configDir = normalizePath(dir);
}

export function getConfigDir(): string {
  return configDir;
}

/** "Sync vault settings" option. OFF by default: the whole configuration
 *  folder stays excluded (historical behavior). ON: it is synced, except for
 *  the exclusions below. */
let syncVaultSettings = false;

export function setSyncVaultSettings(on: boolean): void {
  syncVaultSettings = on;
}

/** Our own plugin folder: contains the OAuth refresh token and, if it were
 *  synced, would create a loop (we write → we push back → we remove…). */
const ownPluginDirs = () => [
  `${configDir}/plugins/drive-on-demand`,
  `${configDir}/plugins/google-drive-fod`, // legacy id (historical installs)
];

/** Panel layout: device-specific and rewritten constantly
 *  (on every tab move) → useless sync noise. */
const deviceLocalFiles = () => [`${configDir}/workspace.json`, `${configDir}/workspace-mobile.json`];

export function isIgnored(path: string): boolean {
  // Validate BEFORE normalization can remove leading/trailing or repeated separators.
  if (hasUnsafeSegment(path)) return true;
  // Compare the paths the disk will see, including aliases on case-insensitive
  // filesystems. Keep the original case for actual reads and writes.
  const p = normalizePath(path).toLowerCase();
  if (!configDir || !p.split('/').includes(configDir.toLowerCase())) return false;
  if (!syncVaultSettings) return true; // option OFF → whole configuration folder excluded
  if (ownPluginDirs().some((d) => p === d.toLowerCase() || p.startsWith(`${d.toLowerCase()}/`))) return true;
  if (deviceLocalFiles().some((f) => p === f.toLowerCase())) return true;
  return false;
}

export class TreeMirror {
  constructor(
    private vault: VaultOps,
    private index: MirrorIndex,
  ) {}

  async sync(nodes: DriveNode[]): Promise<{ created: number; skipped: number }> {
    assertUniqueDrivePaths(nodes);
    // folders first, from shallowest to deepest, so that parents exist
    const ordered = [...nodes].sort((a, b) => {
      if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
      return a.path.split('/').length - b.path.split('/').length;
    });
    let created = 0;
    let skipped = 0;
    for (const n of ordered) {
      if (isIgnored(n.path)) continue;
      const existing = this.index.get(n.path);
      const alreadyInVault = await this.vault.exists(n.path);
      // Never auto-overwrite a file we did not create:
      // - entry already known → preserve its local state (hydrated/pinned)
      // - folder → nothing to hydrate
      // - file already present in the vault but unknown to the index → user content → marked hydrated (no download over it)
      // - otherwise (empty stub we are about to create) → hydratable
      const hydrated = existing ? existing.hydrated : n.isFolder || alreadyInVault ? true : false;
      const entry: MirrorEntry = {
        driveId: n.id,
        mimeType: n.mimeType,
        isFolder: n.isFolder,
        hydrated,
        pinned: existing ? existing.pinned : false,
        headRevisionId: n.headRevisionId,
        modifiedTime: n.modifiedTime,
        md5Checksum: n.md5Checksum,
      };
      if (alreadyInVault) {
        skipped++;
      } else {
        if (n.isFolder) await this.vault.createFolder(n.path);
        else await this.vault.createStub(n.path);
        created++;
      }
      await this.index.set(n.path, entry);
    }
    return { created, skipped };
  }
}
