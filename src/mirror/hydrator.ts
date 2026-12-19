import type { VaultOps } from './tree-mirror';
import type { MirrorIndex } from './mirror-index';
import { DriveClient, isGoogleNative } from '../drive/drive-client';
import { hashContent } from '../util/content-hash';
import { md5 } from '../util/md5';
import { toNfc } from '../util/nfc';
import { LocalSyncError } from '../util/local-sync-error';
import type { CancelToken } from '../util/cancel-token';

export type HydrationContent = { text: string } | { binary: ArrayBuffer };

export type HydrateResult =
  | 'hydrated' | 'already' | 'not-mirrored' | 'folder' | 'google-native';

const TEXT_EXT = new Set(['md', 'markdown', 'txt', 'csv', 'json', 'xml', 'yaml', 'yml', 'html', 'css', 'js', 'ts', 'org', 'tex']);
export function isText(mime: string, path: string): boolean {
  if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml') return true;
  const dot = path.lastIndexOf('.');
  const ext = dot >= 0 ? path.slice(dot + 1).toLowerCase() : '';
  return TEXT_EXT.has(ext);
}

export class Hydrator {
  private pending = new Map<string, Promise<HydrateResult>>();
  constructor(
    private vault: VaultOps,
    private index: MirrorIndex,
    private drive: DriveClient,
  ) {}

  hydrate(path: string, prefetched?: HydrationContent, token?: CancelToken): Promise<HydrateResult> {
    const normalized = toNfc(path);
    const pending = this.pending.get(normalized);
    if (pending) return pending;
    const run = this.hydrateNow(normalized, prefetched, token).finally(() => {
      if (this.pending.get(normalized) === run) this.pending.delete(normalized);
    });
    this.pending.set(normalized, run);
    return run;
  }

  private async assertEmpty(path: string, text: boolean): Promise<void> {
    const empty = text
      ? (await this.vault.readText(path)).length === 0
      : (await this.vault.readBinary(path)).byteLength === 0;
    if (!empty) throw new LocalSyncError(`Cannot hydrate over local content: ${path}`);
  }

  private async hydrateNow(path: string, prefetched?: HydrationContent, token?: CancelToken): Promise<HydrateResult> {
    const e = this.index.get(path);
    if (!e) return 'not-mirrored';
    if (e.isFolder) return 'folder';
    if (e.hydrated) return 'already';
    if (isGoogleNative(e.mimeType)) return 'google-native';

    const text = isText(e.mimeType, path);
    await this.assertEmpty(path, text);
    if (text) {
      const content = prefetched && 'text' in prefetched ? prefetched.text : await this.drive.readText(e.driveId);
      await this.assertEmpty(path, true);
      token?.throwIfCancelled();
      if (this.index.get(path) !== e || e.hydrated) throw new LocalSyncError(`Hydration target changed while downloading: ${path}`);
      await this.vault.writeText(path, content);
      await this.index.completeHydration(path, e, { syncedHash: hashContent(content) });
    } else {
      // binary (PDF, image, etc.): downloaded as is; its MD5 serves as the baseline to
      // know whether it was modified here.
      const buffer = prefetched && 'binary' in prefetched ? prefetched.binary : await this.drive.readBinary(e.driveId);
      await this.assertEmpty(path, false);
      token?.throwIfCancelled();
      if (this.index.get(path) !== e || e.hydrated) throw new LocalSyncError(`Hydration target changed while downloading: ${path}`);
      await this.vault.writeBinary(path, buffer);
      await this.index.completeHydration(path, e, { md5Checksum: md5(buffer) });
    }
    return 'hydrated';
  }
}
