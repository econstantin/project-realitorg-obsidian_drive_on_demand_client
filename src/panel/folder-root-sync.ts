import { assertUniqueDrivePaths, isFolder, localName, type DriveClient, type DriveMeta, type DriveNode, type ReportDriveRead } from '../drive/drive-client';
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
import type { CompletedDirectory } from './recovery-checkpoint';

export type RootSyncReason = DiscoveryReason | 'manual';

export interface DiscoveryProgress {
  phase: 'listing' | 'syncing' | 'uploading';
  foldersListed: number;
  foldersFound: number;
  filesProcessed: number;
  filesFound: number;
  current: string;
}

export interface DiscoveryObserver {
  onRequest?: ReportDriveRead;
  onStart?: (cancel: CancelToken, reason: RootSyncReason) => void;
  onProgress?: (progress: DiscoveryProgress) => void;
  onFinish?: (error: unknown, progress: DiscoveryProgress) => void;
}

export interface FolderRootSyncOptions extends DiscoveryObserver {
  root: () => WorkingRoot | null;
  drive: Pick<DriveClient, 'children' | 'verifySyncTarget'> & Partial<Pick<DriveClient, 'withRequestProgress'>>;
  engine: Pick<SyncEngine, 'syncRootChildrenAutomatically' | 'syncFolderChildrenAutomatically' | 'completeFolderChildrenAutomatically' | 'discoveryIdentities' | 'preserveFullAncestors'>
    & Partial<Pick<SyncEngine, 'canReuseDiscovery'>>;
  create: Pick<CreateManager, 'handleCreate'>;
  vault: Pick<VaultOps, 'listChildren'>;
}

interface DirectoryListing {
  id: string;
  path: string;
  node?: DriveNode;
  children?: DriveNode[];
  parent?: DirectoryListing;
  failed?: boolean;
  descend?: ReadonlySet<string>;
}

export interface DiscoveryFolder {
  id: string;
  path: string;
  /** Recurse into these immediate child folders. The listing still validates all siblings. */
  descend: ReadonlySet<string>;
}

export interface DiscoveryOptions {
  /** Reuse only finished directories; every new transfer still uses live checks. */
  resume?: { directories: readonly CompletedDirectory[]; save: (directory: CompletedDirectory) => Promise<void> };
  targets?: readonly DiscoveryFolder[];
  verifyInventory?: (listed: ReadonlyMap<string, DriveNode>) => Promise<void>;
  reconcileProjections?: (ids: readonly string[]) => Promise<void>;
  deferLocalSweep?: boolean;
  /** Report discovery inside an existing operation instead of opening a separate one. */
  observer?: DiscoveryObserver;
  /** Observe shared progress without replacing the discovery owner. */
  listener?: DiscoveryObserver;
}

interface DiscoveryRun {
  root: WorkingRoot;
  reason: RootSyncReason;
  options: DiscoveryOptions;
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

  sync(cancel?: CancelToken, reason: RootSyncReason = 'manual', options: DiscoveryOptions = {}): Promise<void> {
    const root = this.options.root();
    if (!root) return Promise.resolve();
    if (!options.targets && this.active?.root === root && !this.active.options.targets) {
      if (cancel) this.active.callers.add(cancel);
      return this.active.promise;
    }
    const request: DiscoveryRun = { root, reason, options, callers: new Set(cancel ? [cancel] : []), promise: Promise.resolve() };
    const run = this.queue.then(() => this.apply(request)).finally(() => {
      if (this.active === request) this.active = undefined;
    });
    request.promise = run;
    this.active = request;
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Sweep missed local creates only after a successful, current remote inventory. */
  sweepLocal(valid: () => boolean = () => true, onItem: (path: string) => void = () => {}): Promise<void> {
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
      await this.walkLocal('', token, onItem, failures);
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
    const { root, reason, callers, options } = request;
    const { targets } = options;
    const observers = [options.observer ?? this.options, ...(options.listener ? [options.listener] : [])];
    const onRequest: ReportDriveRead | undefined = observers.some(observer => observer.onRequest)
      ? request => { for (const observer of observers) observer.onRequest?.(request); } : undefined;
    const drive = onRequest ? this.options.drive.withRequestProgress?.(onRequest) ?? this.options.drive : this.options.drive;
    const current = () => this.options.root() === root && this.options.root()?.id === root.id;
    const token = new class extends CancelToken {
      override throwIfCancelled(): void {
        super.throwIfCancelled();
        if (!current() || [...callers].some(c => c.isCancelled)) throw new CancelledError();
      }
    }();
    const seeds = targets && [...targets].sort((a, b) => a.path.length - b.path.length);
    const progress: DiscoveryProgress = { phase: 'listing', foldersListed: 0, foldersFound: seeds?.length ?? 1, filesProcessed: 0, filesFound: 0, current: root.name };
    const report = (phase: DiscoveryProgress['phase'], path: string) => {
      progress.phase = phase; progress.current = path || root.name;
      for (const observer of observers) observer.onProgress?.({ ...progress });
    };
    const failures: string[] = [];
    const asTreeNode = (node: DriveNode): TreeNode => ({ ...node, meta: node });
    const directories: DirectoryListing[] = targets ? [] : [{ id: root.id, path: '' }];
    const completed = new Map(options.resume?.directories.map(directory => [directory.id, directory]));
    const receipt = (directory: DirectoryListing) => {
      const saved = completed.get(directory.id);
      return saved?.path === directory.path ? saved : undefined;
    };
    const nodesFor = (directory: DirectoryListing, children: DriveMeta[]) => children.map(meta => {
      // One Drive name must remain one path component, including in receipts.
      if (!meta.name || /[/\\]/.test(meta.name) || meta.name === '.' || meta.name === '..') {
        throw new LocalSyncError(`Unsafe Drive name: ${meta.name}`);
      }
      return { ...meta, path: toNfc(directory.path ? `${directory.path}/${meta.name}` : meta.name), isFolder: isFolder(meta.mimeType) };
    });
    const unvisited = seeds?.map(target => ({
      ...target,
      node: target.path ? { id: target.id, path: target.path, name: target.path.split('/').at(-1)!,
        mimeType: 'application/vnd.google-apps.folder', modifiedTime: '', isFolder: true } : undefined,
    })) ?? [];
    const identities = new Map<string, string>([[root.id, '']]);
    const scheduled = new Set(directories.map(d => d.id));
    // Prefetch independent directory listings, but validate and apply them in
    // discovery order. Each children() call retains its own live scope check.
    const listings = new Map<DirectoryListing, Promise<{ ok: true; children: DriveMeta[]; reused: boolean } | { ok: false; error: unknown }>>();
    const running = new Set<Promise<void>>();
    let nextListing = 0;
    let consumed = 0;
    let listingConcurrency = 1;
    let stopping = false;
    const prefetch = () => {
      while (!stopping && !token.isCancelled && current() && ![...callers].some(c => c.isCancelled)
        && running.size < listingConcurrency && nextListing < directories.length && nextListing < consumed + 4) {
        const directory = directories[nextListing++];
        const cached = receipt(directory);
        const listing = (cached ? Promise.resolve({ ok: true as const, children: cached.children, reused: true })
          : drive.children(directory.id).then(children => ({ ok: true as const, children, reused: false })))
          .catch((error: unknown) => ({ ok: false as const, error }));
        listings.set(directory, listing);
        const pending = listing.then(() => { running.delete(pending); if (listingConcurrency > 1) prefetch(); });
        running.add(pending);
      }
    };
    try {
      token.throwIfCancelled();
      for (const observer of observers) observer.onStart?.(token, reason);
      let tracked = this.options.engine.discoveryIdentities();
      const restoreAncestors = seeds && this.options.engine.preserveFullAncestors(seeds.map(seed => seed.path));
      const listed = new Map<string, DriveNode>();
      prefetch();
      for (let i = 0; i < directories.length || unvisited.length > 0; i++) {
        if (i === directories.length) {
          // Exhaust earlier recursive branches before admitting a deeper
          // shallow seed. An overlapping seed is already covered at that point.
          const seed = unvisited.shift()!;
          if (scheduled.has(seed.id)) { progress.foldersFound--; i--; continue; }
          directories.push(seed);
          scheduled.add(seed.id);
          consumed = i;
          prefetch();
        }
        const directory = directories[i];
        consumed = i;
        const markFailed = () => {
          for (let entry: DirectoryListing | undefined = directory; entry; entry = entry.parent) entry.failed = true;
        };
        token.throwIfCancelled();
        report('listing', directory.path);
        try {
          // children() finishes ALL pages and retains its live ancestry checks.
          let listing = await listings.get(directory)!;
          token.throwIfCancelled();
          if (!listing.ok) throw listing.error;
          if (listing.reused && !await this.options.engine.canReuseDiscovery?.(directory.id, directory.path, nodesFor(directory, listing.children))) {
            // Check local state at consumption, not during prefetch: a pending
            // transfer or device edit can change it while another folder waits.
            listing = { ok: true, children: await drive.children(directory.id), reused: false };
            token.throwIfCancelled();
          }
          // A prefetched listing does not authorize later local mutations after
          // its folder has moved or been renamed.
          if (!listing.reused) await drive.verifySyncTarget(directory.id, {
            folder: true, parentId: directory.parent?.id,
            name: directory.parent ? directory.node?.name : undefined, path: directory.path,
          });
          token.throwIfCancelled();
          const children = listing.children;
          const nodes = nodesFor(directory, children);
          assertUniqueDrivePaths(nodes);
          const listedIdentities = new Map<string, string>();
          const displaced: string[] = [];
          for (const node of nodes) {
            const path = localName(node.path, node.mimeType);
            const previous = listedIdentities.get(node.id) ?? identities.get(node.id);
            if (previous !== undefined && previous !== path) throw new LocalSyncError(`Ambiguous Drive identity: ${path} also listed at ${previous}`);
            listedIdentities.set(node.id, path);
            const prior = tracked.get(node.id);
            if (prior !== undefined && prior !== path) displaced.push(node.id);
          }
          if (displaced.length > 0) {
            await options.reconcileProjections?.([...new Set(displaced)]);
            token.throwIfCancelled();
            tracked = this.options.engine.discoveryIdentities();
            for (const id of displaced) {
              const prior = tracked.get(id);
              if (prior !== undefined && prior !== listedIdentities.get(id)) {
                throw new LocalSyncError(`Drive item changed paths during discovery: ${prior}`);
              }
            }
          }
          // Identical entries repeated across pages must not be processed twice.
          directory.children = [...new Map(nodes.map(n => [n.id, n])).values()].filter(n => !isIgnored(n.path));
          for (const node of directory.children) {
            identities.set(node.id, localName(node.path, node.mimeType));
            if (options.verifyInventory && tracked.has(node.id)) listed.set(node.id, node);
          }
          progress.foldersListed++;
          progress.foldersFound += directory.children.filter(n => n.isFolder && (!directory.descend || directory.descend.has(n.id))).length;
          progress.filesFound += directory.children.filter(n => !n.isFolder).length;
          report('syncing', directory.path);
          const onFileDone = (path: string) => {
            progress.filesProcessed++; report('syncing', path);
          };
          const { failed, blockedFolders } = listing.reused ? { failed: [], blockedFolders: [] } : directory.node
            ? await this.options.engine.syncFolderChildrenAutomatically(asTreeNode(directory.node), directory.children, token, onFileDone)
            : await this.options.engine.syncRootChildrenAutomatically(directory.id, directory.children, token, onFileDone);
          if (listing.reused) {
            progress.filesProcessed += directory.children.filter(n => !n.isFolder).length;
            report('syncing', directory.path);
          } else if (failed.length === 0 && blockedFolders.length === 0) {
            // Receipts need identities/names/revisions, not duplicated absolute
            // paths, parent arrays or transfer metadata for every child.
            await options.resume?.save({ id: directory.id, path: directory.path, children: directory.children.map(child => ({
              id: child.id, name: child.name, mimeType: child.mimeType,
              modifiedTime: child.modifiedTime, headRevisionId: child.headRevisionId,
            })) });
            token.throwIfCancelled();
          }
          failures.push(...failed, ...blockedFolders.map(path => `${path}: Deletion is pending`));
          if (failed.length > 0 || blockedFolders.length > 0) markFailed();
          token.throwIfCancelled();
          for (const node of directory.children.filter(n => n.isFolder)) {
            if ((!directory.descend || directory.descend.has(node.id)) && !scheduled.has(node.id)
              && !blockedFolders.includes(node.path)) {
              directories.push({ id: node.id, path: node.path, node, parent: directory });
              scheduled.add(node.id);
            }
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
      await restoreAncestors?.(token);
      await options.verifyInventory?.(listed);
      token.throwIfCancelled();
      if (!targets && !options.deferLocalSweep) await this.walkLocal('', token, path => report('uploading', path), failures);
      if (failures.length) throw new LocalSyncError(`Folder sync needs attention: ${failures.join('; ')}`);
      for (const observer of observers) observer.onFinish?.(undefined, { ...progress });
    } catch (error) {
      for (const observer of observers) observer.onFinish?.(error, { ...progress });
      throw error;
    } finally {
      // A root transition must drain every admitted request before proceeding.
      stopping = true;
      await Promise.allSettled([...running]);
    }
  }
}
