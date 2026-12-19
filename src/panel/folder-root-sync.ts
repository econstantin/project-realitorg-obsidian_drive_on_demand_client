import { assertUniqueDrivePaths, isFolder, type DriveClient, type DriveMeta, type DriveNode } from '../drive/drive-client';
import { isIgnored } from '../mirror/tree-mirror';
import type { VaultOps } from '../mirror/tree-mirror';
import { CancelToken, CancelledError } from '../util/cancel-token';
import { LocalSyncError } from '../util/local-sync-error';
import { errorText } from '../util/error-text';
import { isNetworkError } from '../util/network-error';
import { toNfc } from '../util/nfc';
import type { WorkingRoot } from './working-root';
import type { SyncEngine } from './sync-engine';
import type { CreateManager } from './create-manager';
import type { TreeNode } from './tree-model';
import type { DiscoveryReason } from './incremental-root-scan';

export type RootSyncReason = DiscoveryReason | 'manual';

export interface DiscoveryProgress {
  phase: 'listing' | 'syncing' | 'uploading';
  foldersListed: number;
  foldersFound: number;
  filesProcessed: number;
  filesFound: number;
  current: string;
}

export interface FolderRootSyncOptions {
  root: () => WorkingRoot | null;
  drive: Pick<DriveClient, 'children' | 'verifySyncTarget'>;
  engine: Pick<SyncEngine, 'syncFileAutomatically' | 'syncFolderChildrenAutomatically' | 'completeFolderChildrenAutomatically'>;
  create: Pick<CreateManager, 'handleCreate'>;
  vault: Pick<VaultOps, 'listChildren'>;
  onStart?: (cancel: CancelToken, reason: RootSyncReason) => void;
  onProgress?: (progress: DiscoveryProgress) => void;
  onFinish?: (error: unknown, progress: DiscoveryProgress) => void;
}

interface DirectoryListing {
  id: string;
  path: string;
  node?: DriveNode;
  children?: DriveNode[];
  parent?: DirectoryListing;
  failed?: boolean;
}

interface DiscoveryRun {
  root: WorkingRoot;
  reason: RootSyncReason;
  callers: Set<CancelToken>;
  promise: Promise<void>;
}

/** Validate a complete paginated sibling listing before applying any of it. Notes
 * are downloaded directory by directory, without first inventorying the vault.
 * The empty vault root is never indexed. */
export class FolderRootSync {
  private queue: Promise<void> = Promise.resolve();
  private active?: DiscoveryRun;
  constructor(private options: FolderRootSyncOptions) {}

  whenIdle(): Promise<void> { return this.queue; }

  sync(cancel?: CancelToken, reason: RootSyncReason = 'manual'): Promise<void> {
    const root = this.options.root();
    if (!root) return Promise.resolve();
    if (this.active?.root === root) {
      if (cancel) this.active.callers.add(cancel);
      return this.active.promise;
    }
    const request: DiscoveryRun = { root, reason, callers: new Set(cancel ? [cancel] : []), promise: Promise.resolve() };
    const run = this.queue.then(() => this.apply(request)).finally(() => {
      if (this.active === request) this.active = undefined;
    });
    request.promise = run;
    this.active = request;
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Sweep missed local creates only after a successful, current remote inventory. */
  sweepLocal(valid: () => boolean = () => true): Promise<void> {
    const root = this.options.root();
    if (!root) return Promise.resolve();
    const run = this.queue.then(async () => {
      const token = new class extends CancelToken {
        override throwIfCancelled(): void {
          if (!valid() || root !== thisRoot()) throw new CancelledError();
        }
      }();
      const thisRoot = this.options.root;
      const failures: string[] = [];
      await this.walkLocal('', token, () => {}, failures);
      if (failures.length) throw new LocalSyncError(`Folder sync needs attention: ${failures.join('; ')}`);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async walkLocal(parent: string, token: CancelToken, report: (path: string) => void, failures: string[]): Promise<void> {
    token.throwIfCancelled();
    for (const child of this.options.vault.listChildren(parent)) {
      const path = toNfc(parent ? `${parent}/${child.name}` : child.name);
      if (isIgnored(path)) continue;
      token.throwIfCancelled(); report(path);
      try { await this.options.create.handleCreate(path, child.isFolder); }
      catch (error) { token.throwIfCancelled(); failures.push(`${path}: ${errorText(error)}`); }
      token.throwIfCancelled();
      if (child.isFolder) await this.walkLocal(path, token, report, failures);
    }
  }

  private async apply(request: DiscoveryRun): Promise<void> {
    const { root, reason, callers } = request;
    const current = () => this.options.root() === root && this.options.root()?.id === root.id;
    const token = new class extends CancelToken {
      override throwIfCancelled(): void {
        super.throwIfCancelled();
        if (!current() || [...callers].some(c => c.isCancelled)) throw new CancelledError();
      }
    }();
    const progress: DiscoveryProgress = { phase: 'listing', foldersListed: 0, foldersFound: 1, filesProcessed: 0, filesFound: 0, current: root.name };
    const report = (phase: DiscoveryProgress['phase'], path: string) => {
      progress.phase = phase; progress.current = path || root.name;
      this.options.onProgress?.({ ...progress });
    };
    const failures: string[] = [];
    const asTreeNode = (node: DriveNode): TreeNode => ({ ...node, meta: node });
    const directories: DirectoryListing[] = [{ id: root.id, path: '' }];
    const identities = new Map<string, string>([[root.id, '']]);
    // Prefetch independent directory listings, but validate and apply them in
    // discovery order. Each children() call retains its own live scope check.
    const listings = new Map<DirectoryListing, Promise<{ ok: true; children: DriveMeta[] } | { ok: false; error: unknown }>>();
    const running = new Set<Promise<void>>();
    let nextListing = 0;
    let consumed = 0;
    let listingConcurrency = 1;
    let stopping = false;
    const prefetch = () => {
      while (!stopping && !token.isCancelled && current() && ![...callers].some(c => c.isCancelled)
        && running.size < listingConcurrency && nextListing < directories.length && nextListing < consumed + 4) {
        const directory = directories[nextListing++];
        const listing = this.options.drive.children(directory.id).then(
          children => ({ ok: true as const, children }), (error: unknown) => ({ ok: false as const, error }),
        );
        listings.set(directory, listing);
        const pending = listing.then(() => { running.delete(pending); if (listingConcurrency > 1) prefetch(); });
        running.add(pending);
      }
    };
    try {
      token.throwIfCancelled();
      this.options.onStart?.(token, reason);
      prefetch();
      for (let i = 0; i < directories.length; i++) {
        const directory = directories[i];
        consumed = i;
        const markFailed = () => {
          for (let entry: DirectoryListing | undefined = directory; entry; entry = entry.parent) entry.failed = true;
        };
        token.throwIfCancelled();
        report('listing', directory.path);
        try {
          // children() finishes ALL pages and retains its live ancestry checks.
          const listing = await listings.get(directory)!;
          token.throwIfCancelled();
          if (!listing.ok) throw listing.error;
          // A prefetched listing does not authorize later local mutations after
          // its folder has moved or been renamed.
          await this.options.drive.verifySyncTarget(directory.id, directory.node
            ? { folder: true, parentId: directory.parent!.id, name: directory.node.name, path: directory.path }
            : { folder: true, path: '' });
          token.throwIfCancelled();
          const children = listing.children;
          const nodes = children.map(meta => {
            // A Drive name is one path component. Separators could otherwise alias
            // a file discovered later, after an early download had already begun.
            if (!meta.name || /[/\\]/.test(meta.name) || meta.name === '.' || meta.name === '..') {
              throw new LocalSyncError(`Unsafe Drive name: ${meta.name}`);
            }
            return { ...meta, path: toNfc(directory.path ? `${directory.path}/${meta.name}` : meta.name), isFolder: isFolder(meta.mimeType) };
          });
          assertUniqueDrivePaths(nodes);
          const listedIdentities = new Map<string, string>();
          for (const node of nodes) {
            const previous = listedIdentities.get(node.id) ?? identities.get(node.id);
            if (previous !== undefined && previous !== node.path) throw new LocalSyncError(`Ambiguous Drive identity: ${node.path}`);
            listedIdentities.set(node.id, node.path);
          }
          // Identical entries repeated across pages must not be processed twice.
          directory.children = [...new Map(nodes.map(n => [n.id, n])).values()].filter(n => !isIgnored(n.path));
          for (const node of directory.children) identities.set(node.id, node.path);
          progress.foldersListed++;
          progress.foldersFound += directory.children.filter(n => n.isFolder).length;
          progress.filesFound += directory.children.filter(n => !n.isFolder).length;
          report('syncing', directory.path);
          let failed: string[] = [];
          if (directory.node) {
            const result = await this.options.engine.syncFolderChildrenAutomatically(asTreeNode(directory.node), directory.children, token, path => {
              progress.filesProcessed++; report('syncing', path);
            });
            failed = result.failed;
            failures.push(...failed);
          } else {
            for (const node of directory.children.filter(n => !n.isFolder)) {
              token.throwIfCancelled(); report('syncing', node.path);
              try { await this.options.engine.syncFileAutomatically(asTreeNode(node), token); }
              catch (error) {
                token.throwIfCancelled();
                if (isNetworkError(error)) throw error;
                failed.push(node.path); failures.push(`${node.path}: ${errorText(error)}`);
              }
              progress.filesProcessed++; report('syncing', node.path);
            }
          }
          if (failed.length > 0) markFailed();
          token.throwIfCancelled();
          for (const node of directory.children.filter(n => n.isFolder)) {
            if (!failed.some(p => p === node.path || node.path.startsWith(p + '/'))) directories.push({ id: node.id, path: node.path, node, parent: directory });
          }
          if (i > 0) listingConcurrency = 4;
          prefetch();
        } catch (error) {
          token.throwIfCancelled();
          if (isNetworkError(error)) throw error;
          markFailed();
          failures.push(`${directory.path || root.name}: ${errorText(error)}`);
          // No items from an invalid/ambiguous sibling listing were applied.
          // Independent directories can still be discovered and downloaded.
        }
        prefetch();
      }
      // Children finish before their parents can claim full offline availability.
      for (const directory of [...directories].reverse()) {
        token.throwIfCancelled();
        if (directory.node && directory.children && !directory.failed) {
          await this.options.engine.completeFolderChildrenAutomatically(asTreeNode(directory.node), directory.children, token);
        }
      }
      // Do not upload against an incomplete or ambiguous remote inventory.
      if (failures.length) throw new LocalSyncError(`Folder sync needs attention: ${failures.join('; ')}`);
      await this.walkLocal('', token, path => report('uploading', path), failures);
      if (failures.length) throw new LocalSyncError(`Folder sync needs attention: ${failures.join('; ')}`);
      this.options.onFinish?.(undefined, { ...progress });
    } catch (error) {
      this.options.onFinish?.(error, { ...progress });
      throw error;
    } finally {
      // A root transition must drain every admitted request before proceeding.
      stopping = true;
      await Promise.allSettled([...running]);
    }
  }
}
