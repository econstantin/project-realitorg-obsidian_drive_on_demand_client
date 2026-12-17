import type { PersistAdapter } from '../auth/token-store';

export interface WorkingRoot {
  id: string;
  name: string;
}

/** Working folder: starting point of the panel and effective root of the vault.
 *  `null` = actual Drive root (default). Persisted under the `workingRoot` key.
 *  When a working folder is set, everything is relative to it: its
 *  children appear at the vault root (e.g. "Projects/notes.md" → "notes.md"). */
export class WorkingRootStore {
  private current: WorkingRoot | null = null;

  constructor(private adapter: PersistAdapter) {}

  async load(): Promise<void> {
    const d = await this.adapter.load();
    const w = d.workingRoot;
    if (w && typeof w === 'object' && !Array.isArray(w)) {
      const { id, name } = w as Record<string, unknown>;
      if (typeof id === 'string' && id && typeof name === 'string') {
        this.current = { id, name };
        return;
      }
    }
    this.current = null;
  }

  private async persist(): Promise<void> {
    const d = await this.adapter.load();
    if (this.current) d.workingRoot = { ...this.current };
    else delete d.workingRoot;
    await this.adapter.save({ ...d });
  }

  /** The working folder, or null if Drive root. */
  get(): WorkingRoot | null {
    return this.current;
  }

  /** True if a working subfolder is set (not the Drive root). */
  isCustom(): boolean {
    return this.current !== null;
  }

  /** Drive identifier to use as the starting point (folder id, or "root"). */
  rootId(): string {
    return this.current?.id ?? 'root';
  }

  async set(id: string, name: string): Promise<void> {
    this.current = { id, name };
    await this.persist();
  }

  async reset(): Promise<void> {
    this.current = null;
    await this.persist();
  }
}


/** Cleanup is required for every actual root transition, even if only empty
 *  folders are selected. Commit the new root only after cleanup succeeds. */
export async function changeWorkingRoot(
  store: WorkingRootStore,
  picked: WorkingRoot | null,
  options: { syncedCount: number; confirm: () => Promise<boolean>; cleanup: () => Promise<void> },
): Promise<boolean> {
  if ((picked?.id ?? 'root') === store.rootId()) return false;
  if (options.syncedCount > 0 && !(await options.confirm())) return false;
  await options.cleanup();
  if (picked) await store.set(picked.id, picked.name);
  else await store.reset();
  return true;
}
