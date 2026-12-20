/** Fresh sync domain. No dependencies on Obsidian or the V1 managers. */
import type { ArtifactStore, ContentReference } from './artifacts';
export interface Binding {
  accountId: string;
  rootId: string;
  deviceId: string;
  vaultId: string;
  epoch: number;
}
export interface RemoteFile {
  id: string;
  parentId: string | null;
  name: string;
  kind: 'file' | 'folder' | 'unsupported';
  contentId: string;
  /** Optional SHA-256 of actual blob bytes, never a metadata version. */
  fingerprint?: string;
  size?: number;
  trashed?: boolean;
}
export interface FilePage { files: RemoteFile[]; nextPageToken?: string; incomplete?: boolean }
export interface Change { id: string; removed: boolean; file?: RemoteFile }
export interface ChangePage { changes: Change[]; nextPageToken?: string; newStartPageToken?: string }
export class InvalidListingToken extends Error { constructor() { super('Drive listing continuation was rejected; restart this folder'); } }
/** Provider seam, NOT a claim of verified live Google/host guarantees. */
export interface DriveApi {
  account(): Promise<string>;
  startToken(): Promise<string>;
  list(folderId: string, pageToken?: string): Promise<FilePage>;
  changes(pageToken: string): Promise<ChangePage>;
  get(id: string): Promise<RemoteFile | undefined>;
  download(id: string, contentId: string): Promise<Uint8Array>;
  downloadTo?(id: string, contentId: string, artifacts: ArtifactStore, signal?: AbortSignal): Promise<ContentReference>;
  uploadArtifact?(file: RemoteFile, content: ContentReference, artifacts: ArtifactStore, options: {
    create: boolean; session?: string; saveSession: (session: string | undefined) => Promise<void>; signal?: AbortSignal;
  }): Promise<RemoteFile>;
  allocateId(): Promise<string>;
  create(file: RemoteFile, bytes: Uint8Array, keepRevisionForever: true): Promise<RemoteFile>;
  createFolder(file: RemoteFile): Promise<RemoteFile>;
  upload(id: string, bytes: Uint8Array, keepRevisionForever: true): Promise<RemoteFile>;
}
export interface LocalMetadata { path: string; size: number; mtime: number; error?: string }
export interface VaultApi {
  readonly artifacts: ArtifactStore;
  list(): Promise<LocalMetadata[]>;
  stat(path: string): Promise<LocalMetadata | undefined>;
  read(path: string): Promise<Uint8Array | undefined>;
  /** Qualified adapters capture/hash with bounded memory; tests may use read(). */
  capture?(path: string): Promise<ContentReference | undefined>;
  currentFingerprint?(path: string): Promise<string | null>;
  /** Must compare actual bytes and install without an intervening writer.
   * An unsupported host must return false, never silently weaken this contract. */
  install(path: string, expected: string | null, content: ContentReference | Uint8Array): Promise<boolean>;
}
export interface FolderReceipt {
  id: string;
  path: string;
  complete: boolean;
  nextPageToken?: string;
  error?: string;
  attempts: number;
  retryAt: number;
}
export interface Observation { file: RemoteFile; path: string; unavailable?: boolean }
export interface Baseline { path: string; localFingerprint: string; remoteContentId: string }
export interface LocalIntent {
  path: string;
  driveId?: string;
  generation: number;
  metadata: LocalMetadata;
  fingerprint: string;
  content: ContentReference;
}
export interface Work {
  id: string;
  kind: 'download' | 'upload' | 'create' | 'create-folder';
  path: string;
  remote: RemoteFile;
  generation?: number;
  expectedLocal: string | null;
  expectedRemote: string;
  content?: ContentReference;
  fingerprint?: string;
  previous?: ContentReference;
  state: 'pending' | 'running' | 'verified' | 'publishing' | 'blocked';
  attempts: number;
  retryAt: number;
  error?: string;
  uploadSession?: string;
}
export interface Conflict {
  path: string;
  reason: string;
  local?: ContentReference;
  remote?: ContentReference;
  captured?: ContentReference;
  category?: 'namespace' | 'content' | 'membership';
}
export interface Status {
  phase: 'idle' | 'discovering' | 'transferring' | 'blocked' | 'cancelled' | 'failed';
  foldersComplete: number;
  foldersPending: number;
  pending: number;
  completed: number;
  conflicts: number;
  activeRequests: string[];
}
export function sameBinding(a: Binding, b: Binding): boolean {
  return a.accountId === b.accountId && a.rootId === b.rootId && a.deviceId === b.deviceId
    && a.vaultId === b.vaultId && a.epoch === b.epoch;
}
export function safeName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && !/[/\\:*?"<>|]/.test(name) && !Array.from(name).some(character => character.charCodeAt(0) < 32)
    && !/[. ]$/.test(name) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}
export function pathKey(path: string): string { return path.normalize('NFC').toLowerCase(); }
export function included(path: string, configDir: string): boolean {
  const key = pathKey(path); const config = pathKey(configDir);
  return path.split('/').every(safeName)
    && !path.split('/').some(segment => ['.git', '.trash', '.DS_Store'].includes(segment))
    && key !== config && !key.startsWith(`${config}/`);
}
export async function fingerprint(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes).buffer);
  return `sha256:${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')}`;
}
export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
