export interface ScopeMetadata { name?: string; parents?: string[]; mimeType?: string; trashed?: boolean }
export interface FolderGuard { readonly root: string; assertCurrent(): void }
const FOLDER = 'application/vnd.google-apps.folder';

export class DriveItemOutOfScopeError extends Error {}

/** Live ancestry, deliberately without a persistent membership cache. A guard
 * also prevents an operation spanning an asynchronous working-folder change. */
export class FolderScope {
  constructor(private selected: () => string | null, private identity?: () => unknown) {}

  capture(): FolderGuard {
    const root = this.selected();
    const identity = this.identity?.();
    if (!root || root === 'root' || !/^[\w-]+$/.test(root)) throw new Error('Select a real Drive working folder first');
    return { root, assertCurrent: () => {
      if (this.selected() !== root || this.identity?.() !== identity) throw new Error('Drive working folder changed during the operation');
    } };
  }

  async authorize(
    guard: FolderGuard, id: string,
    load: (id: string) => Promise<ScopeMetadata | undefined>,
    options: { edit?: boolean; folder?: boolean; allowGone?: boolean } = {},
  ): Promise<'present' | 'gone'> {
    guard.assertCurrent();
    if (!id || id === 'root' || !/^[\w-]+$/.test(id)) throw new Error('Invalid scoped Drive item');
    if (options.edit && id === guard.root) throw new Error('The Drive working folder itself cannot be edited');
    const root = await load(guard.root); guard.assertCurrent();
    if (!root || root.trashed || root.mimeType !== FOLDER) throw new Error('Drive working folder is unavailable');
    if (id === guard.root) return 'present';
    let visited = 0;
    const walk = async (current: string, ancestors: Set<string>, first: boolean): Promise<boolean> => {
      guard.assertCurrent();
      if (current === guard.root) return true;
      if (++visited > 128 || ancestors.has(current) || !/^[\w-]+$/.test(current)) throw new Error('Unsafe Drive ancestry (cycle or depth limit)');
      const meta = await load(current); guard.assertCurrent();
      if (!meta) return false;
      if (meta.trashed && !options.allowGone) throw new DriveItemOutOfScopeError('Drive ancestry is in the trash');
      if ((!first || options.folder) && meta.mimeType !== FOLDER) throw new Error('Drive parent is not a folder');
      const next = new Set(ancestors); next.add(current);
      for (const parent of meta.parents ?? []) if (await walk(parent, next, false)) return true;
      return false;
    };
    // A confirmed absent item needs no trash request. Inaccessibility is also
    // represented by Drive's 404, but can never authorize a write.
    if (options.allowGone) {
      const meta = await load(id); guard.assertCurrent();
      if (!meta) return 'gone';
    }
    if (!await walk(id, new Set(), true)) throw new DriveItemOutOfScopeError('Drive item is outside the working folder');
    guard.assertCurrent();
    return 'present';
  }
}
