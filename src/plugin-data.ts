import { DRIVE_SCOPE, hasOnlyScope } from './auth/drive-permissions';
import type { PersistAdapter } from './auth/token-store';

export class PluginDataStore {
  private blob: Record<string, unknown> = {};

  constructor(
    private loadFn: () => Promise<Record<string, unknown> | null>,
    private saveFn: (d: Record<string, unknown>) => Promise<void>,
  ) {}

  async init(): Promise<void> {
    this.blob = (await this.loadFn()) ?? {};
  }

  get(): Record<string, unknown> {
    return this.blob;
  }

  async persist(): Promise<void> {
    await this.saveFn(this.blob);
  }
}

/** Older versions did not record an account owner. Keep their metadata locally,
 *  but never authorize uploads or interpret inaccessible IDs as deletions from it. */
export async function quarantineUnboundSyncState(store: PluginDataStore): Promise<boolean> {
  const blob = store.get();
  const binding = blob.accountBinding as { accountId?: unknown } | undefined;
  if (typeof binding?.accountId === 'string' && binding.accountId.length > 0) return false;
  const keys = ['mirror', 'sync', 'outbox', 'workingRoot', 'scheduler', 'treeCache', 'checkProgress', 'pendingDeletes'];
  const meaningful = (value: unknown): boolean => {
    if (value === null || value === undefined || value === '') return false;
    if (typeof value === 'object') return Object.values(value).some(meaningful);
    return true;
  };
  const archived: Record<string, unknown> = {};
  for (const key of keys) if (key in blob) archived[key] = blob[key];
  const hasState = Object.values(archived).some(meaningful);
  if (hasState) {
    const snapshots: unknown[] = Array.isArray(blob.unboundSyncSnapshots) ? blob.unboundSyncSnapshots : [];
    blob.unboundSyncSnapshots = [...snapshots, archived];
  }
  if (Object.keys(archived).length === 0) return false;
  for (const key of keys) delete blob[key];
  const prefs = blob.prefs as Record<string, unknown> | undefined;
  if (prefs) {
    delete prefs.lastAutoCheckAt;
    if (hasState) prefs.autoUpload = false; // old account's broad upload consent cannot authorize a new owner
  }
  await store.persist();
  return hasState;
}

/** Retire incompatible permission models, retaining local recovery metadata.
 * Must run before any manager loads its namespace. Never accesses vault files. */
export async function migrateFolderSyncPermissions(store: PluginDataStore): Promise<boolean> {
  const blob = store.get();
  const token = blob.rt as Record<string, unknown> | undefined;
  const currentModel = blob.drivePermissionModel === 'folder-sync-v1';
  if (hasOnlyScope(token?.scope, DRIVE_SCOPE) || (currentModel && (!token || Object.keys(token).length === 0))) {
    if (!currentModel) { blob.drivePermissionModel = 'folder-sync-v1'; await store.persist(); }
    return false;
  }
  const keys = ['mirror', 'sync', 'outbox', 'workingRoot', 'scheduler', 'treeCache', 'checkProgress', 'pendingDeletes'];
  const archived: Record<string, unknown> = {};
  for (const key of keys) if (key in blob) archived[key] = blob[key];
  const needsReconnect = Boolean(token && Object.keys(token).length > 0) || Object.keys(archived).length > 0;
  blob.drivePermissionModel = 'folder-sync-v1';
  if (!needsReconnect) { await store.persist(); return false; }
  if (Object.keys(archived).length > 0) {
    const snapshots: unknown[] = Array.isArray(blob.legacyDrivePermissionSnapshots) ? blob.legacyDrivePermissionSnapshots : [];
    blob.legacyDrivePermissionSnapshots = [...snapshots, archived];
  }
  for (const key of keys) delete blob[key];
  delete blob.rt;
  delete blob.pendingAuth;
  const prefs = blob.prefs as Record<string, unknown> | undefined;
  if (prefs) { prefs.autoUpload = false; delete prefs.lastAutoCheckAt; }
  await store.persist();
  return true;
}

/** PersistAdapter targeting a `key` sub-object of the shared blob. */
export function keyedAdapter(store: PluginDataStore, key: string): PersistAdapter {
  return {
    async load() {
      const blob = store.get();
      if (typeof blob[key] !== 'object' || blob[key] === null) blob[key] = {};
      return blob[key] as Record<string, unknown>;
    },
    async save(data) {
      store.get()[key] = data;
      await store.persist();
    },
  };
}
