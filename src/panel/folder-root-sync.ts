import { assertUniqueDrivePaths, type DriveClient, type DriveNode } from '../drive/drive-client';
import { isIgnored } from '../mirror/tree-mirror';
import type { VaultOps } from '../mirror/tree-mirror';
import { CancelToken, CancelledError } from '../util/cancel-token';
import { LocalSyncError } from '../util/local-sync-error';
import { errorText } from '../util/error-text';
import { toNfc } from '../util/nfc';
import type { WorkingRoot } from './working-root';
import type { SyncEngine } from './sync-engine';
import type { CreateManager } from './create-manager';
import type { TreeNode } from './tree-model';

export interface FolderRootSyncOptions {
  root: () => WorkingRoot | null;
  drive: Pick<DriveClient, 'subtree'>;
  engine: Pick<SyncEngine, 'syncFileAutomatically' | 'applyFolderSyncAutomatically'>;
  create: Pick<CreateManager, 'handleCreate'>;
  vault: Pick<VaultOps, 'listChildren'>;
}

/** Full discovery is limited to the chosen folder; incremental content sync stays
 * with the existing pull/push managers. The empty vault root is never indexed. */
export class FolderRootSync {
  private queue: Promise<void> = Promise.resolve();
  constructor(private options: FolderRootSyncOptions) {}

  /** Resolves after every already queued pass settles, including failed passes. */
  whenIdle(): Promise<void> { return this.queue; }

  sync(): Promise<void> {
    const run = this.queue.then(() => this.apply());
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async apply(): Promise<void> {
    const root = this.options.root();
    if (!root) return;
    const current = () => this.options.root() === root && this.options.root()?.id === root.id;
    const token = new class extends CancelToken {
      override throwIfCancelled(): void { super.throwIfCancelled(); if (!current()) throw new CancelledError(); }
    }();
    const nodes = await this.options.drive.subtree(root.id, '', token);
    token.throwIfCancelled();
    assertUniqueDrivePaths(nodes);
    const failures: string[] = [];
    const asTreeNode = (node: DriveNode): TreeNode => ({ id: node.id, name: node.name, path: node.path, isFolder: node.isFolder, meta: node });
    for (const node of nodes.filter(n => !n.path.includes('/') && !isIgnored(n.path))) {
      token.throwIfCancelled();
      try {
        if (node.isFolder) {
          const descendants = nodes.filter(n => n.path.startsWith(node.path + '/'));
          const result = await this.options.engine.applyFolderSyncAutomatically(asTreeNode(node), descendants, token);
          failures.push(...result.failed);
        } else await this.options.engine.syncFileAutomatically(asTreeNode(node), token);
      } catch (error) {
        token.throwIfCancelled();
        failures.push(`${node.path}: ${errorText(error)}`);
      }
      token.throwIfCancelled();
    }
    // Walk indexed folders too: a create event may have been missed before restart.
    const walk = async (parent: string): Promise<void> => {
      token.throwIfCancelled();
      for (const child of this.options.vault.listChildren(parent)) {
        const path = toNfc(parent ? `${parent}/${child.name}` : child.name);
        if (isIgnored(path)) continue;
        token.throwIfCancelled();
        try { await this.options.create.handleCreate(path, child.isFolder); }
        catch (error) { token.throwIfCancelled(); failures.push(`${path}: ${errorText(error)}`); }
        token.throwIfCancelled();
        if (child.isFolder) await walk(path);
      }
    };
    await walk('');
    if (failures.length) throw new LocalSyncError(`Folder sync needs attention: ${failures.join('; ')}`);
  }
}
