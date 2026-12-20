import { isFolder, type DriveMeta } from '../drive/drive-client';

export interface RecoveryChange {
  fileId: string;
  removed: boolean;
  name?: string;
  parents?: string[];
  mimeType?: string;
}

/** A receipt records completed work, never permission to transfer cached bytes. */
export interface CompletedDirectory {
  id: string;
  path: string;
  children: DriveMeta[];
}

/** Kept separately from the verified cursor until inventory AND catch-up succeed. */
export interface RecoveryCheckpoint {
  version: 1;
  root: string;
  mapping: string;
  reference: string;
  cursor: string;
  metadataIds: string[];
  metadata: RecoveryChange[];
  applied: string[];
  reconciled: boolean;
  verifyInventory?: boolean;
  directories: CompletedDirectory[];
  queued: RecoveryChange[];
}

const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === 'string');
const change = (value: unknown): value is RecoveryChange => record(value) && typeof value.fileId === 'string' && Boolean(value.fileId)
  && typeof value.removed === 'boolean' && (value.name === undefined || typeof value.name === 'string')
  && (value.parents === undefined || strings(value.parents)) && (value.mimeType === undefined || typeof value.mimeType === 'string');
const safeName = (value: unknown): value is string => typeof value === 'string' && Boolean(value) && !/[/\\]/.test(value) && value !== '.' && value !== '..';
const safePath = (value: unknown): value is string => typeof value === 'string' && (value === '' || value.split('/').every(safeName));
const directory = (value: unknown): value is CompletedDirectory => record(value) && typeof value.id === 'string' && Boolean(value.id)
  && safePath(value.path) && Array.isArray(value.children) && value.children.every(node => record(node)
    && typeof node.id === 'string' && Boolean(node.id) && safeName(node.name) && typeof node.mimeType === 'string'
    && typeof node.modifiedTime === 'string'
    && (node.headRevisionId === undefined || typeof node.headRevisionId === 'string'));

/** Older/corrupt records cause a fresh check, never a partially trusted resume. */
export function readRecoveryCheckpoint(value: unknown): RecoveryCheckpoint | undefined {
  if (!record(value) || value.version !== 1 || !value.root || typeof value.root !== 'string'
    || !value.mapping || typeof value.mapping !== 'string' || !value.reference || typeof value.reference !== 'string'
    || !value.cursor || typeof value.cursor !== 'string' || !strings(value.metadataIds)
    || !Array.isArray(value.metadata) || !value.metadata.every(change) || !strings(value.applied) || typeof value.reconciled !== 'boolean'
    || (value.verifyInventory !== undefined && typeof value.verifyInventory !== 'boolean')
    || !Array.isArray(value.queued) || !value.queued.every(change)
    || !Array.isArray(value.directories) || !value.directories.every(directory)) return;
  const metadataIds = value.metadataIds;
  const metadataReadIds = new Set(value.metadata.map(change => change.fileId));
  if (new Set(metadataIds).size !== metadataIds.length
    || new Set(value.directories.map(d => d.id)).size !== value.directories.length
    || metadataReadIds.size !== value.metadata.length || new Set(value.applied).size !== value.applied.length
    || value.metadata.some(c => !metadataIds.includes(c.fileId))
    || value.applied.some(id => !metadataReadIds.has(id))) return;
  return structuredClone(value) as unknown as RecoveryCheckpoint;
}

/** Changes invalidate the containing listings and moved/changed folder subtrees.
 * Unrelated account-wide changes leave completed folders reusable. */
export function invalidateRecoveryDirectories(checkpoint: RecoveryCheckpoint, changes: readonly RecoveryChange[]): CompletedDirectory[] {
  const dirty = new Set<string>();
  const subtrees = new Set<string>();
  for (const change of changes) {
    for (const parent of change.parents ?? []) dirty.add(parent);
    for (const directory of checkpoint.directories) {
      if (directory.id === change.fileId) subtrees.add(directory.id);
      for (const child of directory.children) if (child.id === change.fileId) {
        dirty.add(directory.id);
        if (isFolder(child.mimeType)) subtrees.add(child.id);
      }
    }
  }
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const directory of checkpoint.directories) if (subtrees.has(directory.id)) {
      for (const child of directory.children) if (isFolder(child.mimeType) && !subtrees.has(child.id)) {
        subtrees.add(child.id); expanded = true;
      }
    }
  }
  return checkpoint.directories.filter(directory => !dirty.has(directory.id) && !subtrees.has(directory.id));
}
