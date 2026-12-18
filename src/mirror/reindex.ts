import type { MirrorIndex } from './mirror-index';
import type { SelectiveSyncState } from '../panel/selective-sync-state';
import { toNfc } from '../util/nfc';
import { LocalSyncError } from '../util/local-sync-error';

/** Moves the index AND sync-state keys of `oldPath` (and its whole
 *  subtree) to `newPath`. Used when a synced file/folder is renamed
 *  or moved (in either direction: local→Drive and Drive→local). */
export async function reindexPaths(
  index: MirrorIndex,
  state: SelectiveSyncState,
  oldPath: string,
  newPath: string,
): Promise<void> {
  oldPath = toNfc(oldPath);
  newPath = toNfc(newPath);
  if (oldPath === newPath) return;
  const paths = index.paths();
  const affected = paths.filter((p) => p === oldPath || p.startsWith(oldPath + '/'));
  if (affected.length === 0) return;
  // Validate the entire destination before any persisted entry or sync state changes.
  // A reverse reindex cannot restore entries overwritten by a collision.
  if (newPath.startsWith(oldPath + '/') || oldPath.startsWith(newPath + '/')
    || paths.some((p) => p === newPath || p.startsWith(newPath + '/'))) {
    throw new LocalSyncError(`Rename destination already tracked or overlaps source: ${newPath}`);
  }
  for (const p of affected) {
    const entry = index.get(p);
    if (!entry) continue;
    const np = newPath + p.slice(oldPath.length);
    const wasSynced = state.isSynced(p);
    await index.delete(p);
    await index.set(np, entry);
    if (wasSynced) {
      await state.setFileSynced(p, false);
      await state.setFileSynced(np, true);
    }
  }
}

/** Stops tracking `path` and its whole subtree (index and state), without touching
 *  files or demoting parent folders: the item disappeared on one side. */
export async function untrackPaths(index: MirrorIndex, state: SelectiveSyncState, path: string): Promise<void> {
  for (const p of index.paths()) {
    if (p === path || p.startsWith(path + '/')) await index.delete(p);
  }
  await state.forget(path);
}
