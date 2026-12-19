import { DriveItemOutOfScopeError, FolderScope, type FolderGuard, type ScopeMetadata } from './folder-scope';
import type { HttpFn, HttpRequest } from '../http';
import { toNfc } from '../util/nfc';
import type { CancelToken } from '../util/cancel-token';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

interface DriveReadDetails {
  endpoint: string;
  fields?: string;
}

export type DriveReadProgress = DriveReadDetails & { startedAt: number; id?: symbol } & (
  | { phase: 'authorizing' | 'waiting' }
  | { phase: 'response'; status: number; finishedAt: number }
  | { phase: 'failed'; during: 'authorizing' | 'waiting'; finishedAt: number }
);

export type ReportDriveRead = (progress: DriveReadProgress) => void;

export interface DriveMeta {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  md5Checksum?: string;
  headRevisionId?: string;
  size?: string;
  parents?: string[];
}

export interface DriveNode extends DriveMeta {
  path: string;
  isFolder: boolean;
}

export function isFolder(mime: string): boolean {
  return mime === FOLDER_MIME;
}
export function isGoogleNative(mime: string): boolean {
  return mime.startsWith('application/vnd.google-apps.') && mime !== FOLDER_MIME;
}

/** Local name of a drive item: a native Google file (Docs/Sheets/Slides, with no
 *  extension on the drive) is a link note `<name>.md` in the vault. */
export function localName(driveName: string, mimeType: string): string {
  return isGoogleNative(mimeType) ? `${driveName}.md` : driveName;
}

/** encodeURIComponent does not escape the apostrophe → encode it explicitly. */
function q(query: string): string {
  return encodeURIComponent(query).replace(/'/g, '%27');
}

/** Drive permits duplicate names; one vault path cannot represent multiple IDs.
 * Reject the whole plan before materializing either identity or its descendants. */
export function assertUniqueDrivePaths(nodes: DriveNode[]): void {
  const paths = new Map<string, string>();
  for (const node of nodes) {
    const path = toNfc(localName(node.path, node.mimeType)).toLowerCase();
    const previous = paths.get(path);
    if (previous && previous !== node.id) throw new Error(`Ambiguous Drive path: ${node.path}. Rename the duplicate items in Drive; both identities have been preserved.`);
    paths.set(path, node.id);
  }
}

export interface DeleteBaseline {
  headRevisionId?: string;
  md5Checksum?: string;
}

export class DeletionConflictError extends Error {}

export interface DriveClientOptions {
  syncRoot: () => string | null;
  /** Stable working-root object or epoch, to detect a switch away and back. */
  scopeIdentity?: () => unknown;
}

export class DriveChangesError extends Error {
  constructor(readonly status: number, readonly invalidCursor = false) {
    super(`Drive changes ${status}${invalidCursor ? ': saved cursor rejected' : ''}`);
  }
}

type SyncTarget = { parentId?: string; name?: string; mimeType?: string; folder?: boolean; path?: string };
interface DiscoveryChecks {
  guard: FolderGuard;
  load: (id: string) => Promise<ScopeMetadata | undefined>;
}

export class DriveClient {
  private scope?: FolderScope;
  private reportRequest?: ReportDriveRead;
  constructor(
    private http: HttpFn,
    private token: () => Promise<string>,
    private rootId = 'root',
    options?: DriveClientOptions,
  ) { this.scope = options ? new FolderScope(options.syncRoot, options.scopeIdentity) : undefined; }

  /** Observe this operation alone, with the same live scope and transport. */
  withRequestProgress(report: ReportDriveRead): DriveClient {
    const drive = new DriveClient(this.http, this.token, this.rootId);
    drive.scope = this.scope;
    drive.reportRequest = report;
    return drive;
  }

  private requestDetails(req: HttpRequest): DriveReadDetails {
    const url = new URL(req.url);
    const file = /^(\/(?:upload\/)?drive\/v[23]\/files)\/[^/]+$/.exec(url.pathname);
    const media = url.searchParams.get('alt') === 'media' ? '?alt=media' : '';
    const path = file ? `${file[1]}/{fileId}${media}` : url.pathname === '/drive/v3/files' ? '/drive/v3/files' : 'Google Drive API';
    const fields = url.searchParams.get('fields');
    return { endpoint: `${req.method ?? 'GET'} ${path}`, fields: fields && /^[\w(),*/]+$/.test(fields) ? fields : undefined };
  }

  private async request(req: HttpRequest, guard?: FolderGuard,
    diagnostics?: { details: DriveReadDetails; report: ReportDriveRead }) {
    const report = diagnostics?.report ?? this.reportRequest;
    const details = report && { ...(diagnostics?.details ?? this.requestDetails(req)), id: Symbol() };
    let startedAt = details ? performance.now() : 0;
    let phase: 'authorizing' | 'waiting' = 'authorizing';
    if (details) report?.({ ...details, phase, startedAt });
    try {
      const accessToken = await this.token();
      guard?.assertCurrent();
      phase = 'waiting';
      if (details) {
        startedAt = performance.now();
        report?.({ ...details, phase, startedAt });
      }
      const response = await this.http({ ...req, headers: { Authorization: `Bearer ${accessToken}`, ...req.headers } });
      guard?.assertCurrent();
      if (details) report?.({ ...details, phase: 'response', startedAt, finishedAt: performance.now(), status: response.status });
      return response;
    } catch (error) {
      if (details) report?.({ ...details, phase: 'failed', during: phase, startedAt, finishedAt: performance.now() });
      throw error;
    }
  }

  private async rawMetadata(id: string, guard: FolderGuard, includeName = false): Promise<ScopeMetadata | undefined> {
    const fields = includeName ? 'name,parents,mimeType,trashed' : 'parents,mimeType,trashed';
    const res = await this.request({ url: `${API}/files/${encodeURIComponent(id)}?fields=${fields}` }, guard);
    if (res.status === 404) return undefined;
    if (res.status !== 200) throw new Error(`Drive ancestry ${res.status}`);
    return res.json<ScopeMetadata>();
  }

  private async authorize(id: string, options: { edit?: boolean; folder?: boolean; allowGone?: boolean } = {}, guard = this.scope?.capture()) {
    if (guard) await this.scope!.authorize(guard, id, item => this.rawMetadata(item, guard), options);
    return guard;
  }

  /** One bounded discovery phase. Check each item independently against a
   * shared set of fresh ancestor reads. Never reuse this across media I/O. */
  discoveryChecks(phase: 'transfer' | 'materialize'): DiscoveryChecks | undefined {
    const guard = this.scope?.capture();
    if (!guard) return;
    const reads = new Map<string, Promise<ScopeMetadata | undefined>>();
    return { guard, load: id => {
      // Media authorization must read each target and then walk its current
      // parents. Only the root lookup, which precedes either, can be shared.
      if (phase === 'transfer' && id !== guard.root) return this.rawMetadata(id, guard);
      let read = reads.get(id);
      if (!read) {
        read = this.rawMetadata(id, guard, phase === 'materialize' && id !== guard.root);
        reads.set(id, read);
      }
      return read;
    } };
  }

  /** Revalidate scope and, when supplied, the path before local materialization. */
  async verifySyncTarget(fileId: string, expected?: SyncTarget, checks?: DiscoveryChecks): Promise<void> {
    if (!expected) { await this.authorize(fileId); return; }
    const guard = checks?.guard ?? this.scope?.capture();
    if (!guard) return;
    const validId = (id: string) => Boolean(id) && id !== 'root' && /^[\w-]+$/.test(id);
    if (!validId(fileId) || (expected.parentId !== undefined && !validId(expected.parentId))) {
      throw new Error('Invalid scoped Drive item');
    }
    // These reads belong only to this verification. Loading the known nodes in
    // parallel avoids serial round trips without carrying membership forward
    // from the earlier prefetch or from a different operation.
    const ids = [...new Set([guard.root, fileId, expected.parentId].filter((id): id is string => id !== undefined))];
    const read = (id: string) => checks?.load(id) ?? this.rawMetadata(id, guard,
      (id === fileId && expected.name !== undefined) || (expected.path !== undefined && id !== guard.root));
    const results = await Promise.allSettled(ids.map(read));
    guard.assertCurrent();
    const metadata = new Map<string, ScopeMetadata | undefined>();
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason as unknown;
      metadata.set(ids[i], result.value);
    }
    const load = async (id: string) => {
      if (!metadata.has(id)) metadata.set(id, await read(id));
      const meta = metadata.get(id);
      if (id === fileId && meta && ((expected.parentId !== undefined && !meta.parents?.includes(expected.parentId))
        || (expected.name !== undefined && meta.name !== expected.name)
        || (expected.mimeType !== undefined && meta.mimeType !== expected.mimeType))) {
        throw new Error('Drive item moved, was renamed, or changed type during discovery');
      }
      return meta;
    };
    await this.scope!.authorize(guard, fileId, load, { folder: expected.folder });
    // The target may have multiple parents. Its expected projection must itself
    // remain within the selected root, even if another parent does.
    if (expected.parentId !== undefined) await this.scope!.authorize(guard, expected.parentId, load, { folder: true });
    if (expected.path !== undefined) {
      const segments = expected.path ? expected.path.split('/') : [];
      const matches = async (id: string, index: number, seen: Set<string>): Promise<boolean> => {
        guard.assertCurrent();
        if (index < 0) return id === guard.root;
        if (id === guard.root) return false;
        if (!validId(id) || seen.has(id) || seen.size >= 128) throw new Error('Unsafe Drive ancestry (cycle or depth limit)');
        const meta = await load(id);
        guard.assertCurrent();
        if (!meta || meta.trashed || toNfc(meta.name ?? '') !== segments[index]
          || ((index < segments.length - 1 || expected.folder) && meta.mimeType !== FOLDER_MIME)) return false;
        const parents = id === fileId && expected.parentId !== undefined ? [expected.parentId] : meta.parents ?? [];
        if (id === fileId && expected.parentId !== undefined && !meta.parents?.includes(expected.parentId)) return false;
        const next = new Set(seen); next.add(id);
        for (const parent of parents) if (await matches(parent, index - 1, next)) return true;
        return false;
      };
      if (!await matches(fileId, segments.length - 1, new Set())) {
        throw new Error('Drive item moved or was renamed during discovery');
      }
      guard.assertCurrent();
    }
  }

  async children(folderId: string): Promise<DriveMeta[]> {
    const guard = await this.authorize(folderId, { folder: true });
    const fields = 'nextPageToken,incompleteSearch,files(id,name,mimeType,modifiedTime,md5Checksum,headRevisionId,size,parents)';
    const out: DriveMeta[] = [];
    let pageToken: string | undefined;
    const visited = new Set<string>();
    do {
      if (pageToken && visited.has(pageToken)) throw new Error('Drive folder listing repeated a page token');
      if (pageToken) visited.add(pageToken);
      if (pageToken) await this.authorize(folderId, { folder: true }, guard);
      const url =
        `${API}/files?q=${q(`'${folderId.replace(/'/g, "\\'")}' in parents and trashed=false`)}` +
        `&fields=${encodeURIComponent(fields)}&pageSize=1000` +
        (pageToken ? `&pageToken=${pageToken}` : '');
      const res = await this.request({ url }, guard);
      if (res.status !== 200) throw new Error(`Drive children ${res.status}: ${res.text}`);
      const j = res.json<{ nextPageToken?: string; incompleteSearch?: boolean; files?: DriveMeta[] }>();
      if (j.incompleteSearch) throw new Error('Drive returned an incomplete folder listing');
      out.push(...(j.files ?? []));
      pageToken = j.nextPageToken;
    } while (pageToken);
    return out;
  }

  get root(): string {
    return this.rootId;
  }

  /** Connected Google account (email shown in the panel). */
  async aboutUser(): Promise<{ email?: string; name?: string }> {
    const res = await this.request({
      url: `${API}/about?fields=${encodeURIComponent('user(emailAddress,displayName)')}`,
    });
    if (res.status !== 200) throw new Error(`Drive about ${res.status}: ${res.text}`);
    const j = res.json<{ user?: { emailAddress?: string; displayName?: string } }>();
    return { email: j.user?.emailAddress, name: j.user?.displayName };
  }

  /** Start token for the Changes API: a "now" reference point (no
   *  earlier change). Obtain it once, then advance it via listChanges. */
  /** REAL id of the Drive root folder (the "root" alias does not match the `parents`
   *  returned by the API, which give the real id) — needed to map a parent = root. */
  async getRootFolderId(): Promise<string> {
    const res = await this.request({ url: `${API}/files/root?fields=id` });
    if (res.status !== 200) throw new Error(`Drive root id ${res.status}: ${res.text}`);
    return res.json<{ id: string }>().id;
  }

  async getStartPageToken(report?: ReportDriveRead): Promise<string> {
    const res = await this.request({ url: `${API}/changes/startPageToken` }, undefined,
      report && { report, details: { endpoint: 'GET /drive/v3/changes/startPageToken' } });
    if (res.status !== 200) throw new DriveChangesError(res.status);
    const token = res.json<{ startPageToken?: string }>().startPageToken;
    if (typeof token !== 'string' || !token) throw new Error('Drive omitted its start page token');
    return token;
  }

  /** Lists Drive changes since `pageToken` (efficient: one call = everything that has
   *  changed). Paginate via `nextPageToken`; when `newStartPageToken` appears, it is the
   *  token to keep. Each change carries fileId + (if not removed) the name and
   *  current parents of the file, allowing detection of renames/moves.
   *  Account-wide metadata only; callers must filter to the working folder. */
  async listChanges(pageToken: string, report?: ReportDriveRead): Promise<{
    changes: {
      fileId: string;
      removed: boolean;
      name?: string;
      parents?: string[];
      mimeType?: string;
      headRevisionId?: string;
      md5Checksum?: string;
    }[];
    newStartPageToken?: string;
    nextPageToken?: string;
  }> {
    const fields = 'newStartPageToken,nextPageToken,changes(fileId,removed,file(name,parents,trashed,mimeType,headRevisionId,md5Checksum))';
    const url =
      `${API}/changes?pageToken=${encodeURIComponent(pageToken)}` +
      `&pageSize=200&fields=${encodeURIComponent(fields)}`;
    const res = await this.request({ url }, undefined,
      report && { report, details: { endpoint: 'GET /drive/v3/changes', fields } });
    if (res.status !== 200) {
      let invalidCursor = res.status === 410;
      if (res.status === 400) {
        try {
          const details = res.json<{ error?: { errors?: { reason?: string; location?: string }[] } }>();
          invalidCursor = details.error?.errors?.some(e => e.reason === 'invalidPageToken'
            || (e.reason === 'invalid' && e.location === 'pageToken')) ?? false;
        } catch { /* An unrecognized 400 must not reset the cursor. */ }
      }
      throw new DriveChangesError(res.status, invalidCursor);
    }
    const j = res.json<{
      changes?: {
        fileId: string;
        removed?: boolean;
        file?: Partial<DriveMeta> & { trashed?: boolean };
      }[];
      newStartPageToken?: string;
      nextPageToken?: string;
    }>();
    const changes = (j.changes ?? []).map((c) => ({
      fileId: c.fileId,
      removed: Boolean(c.removed || c.file?.trashed),
      name: c.file?.name,
      parents: c.file?.parents,
      mimeType: c.file?.mimeType,
      headRevisionId: c.file?.headRevisionId,
      md5Checksum: c.file?.md5Checksum,
    }));
    return { changes, newStartPageToken: j.newStartPageToken, nextPageToken: j.nextPageToken };
  }

  private async authorizeDownload(fileId: string, checks?: DiscoveryChecks): Promise<FolderGuard | undefined> {
    if (!checks) return this.authorize(fileId);
    await this.scope!.authorize(checks.guard, fileId, checks.load);
    return checks.guard;
  }

  async readText(fileId: string, checks?: DiscoveryChecks): Promise<string> {
    const guard = await this.authorizeDownload(fileId, checks);
    const res = await this.request({ url: `${API}/files/${encodeURIComponent(fileId)}?alt=media` }, guard);
    if (res.status !== 200) throw new Error(`Drive readText ${res.status}`);
    return res.text;
  }

  async readBinary(fileId: string, checks?: DiscoveryChecks): Promise<ArrayBuffer> {
    const guard = await this.authorizeDownload(fileId, checks);
    const res = await this.request({ url: `${API}/files/${encodeURIComponent(fileId)}?alt=media` }, guard);
    if (res.status !== 200 || !res.arrayBuffer) throw new Error(`Drive readBinary ${res.status}`);
    return res.arrayBuffer;
  }

  async subtree(folderId: string, parentPath = '', token?: CancelToken): Promise<DriveNode[]> {
    const guard = this.scope?.capture();
    const seen = new Set<string>();
    const nodes: DriveNode[] = [];
    const walk = async (fid: string, prefix: string): Promise<void> => {
      guard?.assertCurrent();
      if (seen.has(fid)) throw new Error('Drive folder cycle');
      seen.add(fid);
      token?.throwIfCancelled();
      for (const it of await this.children(fid)) {
        guard?.assertCurrent();
        token?.throwIfCancelled();
        const path = prefix ? `${prefix}/${it.name}` : it.name;
        const folder = isFolder(it.mimeType);
        nodes.push({ ...it, path, isFolder: folder });
        if (folder) await walk(it.id, path);
      }
    };
    await walk(folderId, parentPath);
    assertUniqueDrivePaths(nodes);
    return nodes;
  }

  async listTree(): Promise<DriveNode[]> {
    return this.subtree(this.scope?.capture().root ?? this.rootId, '');
  }

  async updateText(fileId: string, content: string): Promise<string | undefined> {
    const guard = await this.authorize(fileId, { edit: true });
    const res = await this.request({
      url: `${UPLOAD}/files/${encodeURIComponent(fileId)}?uploadType=media&keepRevisionForever=true&fields=headRevisionId`,
      method: 'PATCH',
      headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
      body: content,
    }, guard);
    if (res.status !== 200) throw new Error(`Drive updateText ${res.status}: ${res.text}`);
    return res.json<{ headRevisionId?: string }>().headRevisionId;
  }

  /** Replaces the content of a binary file, byte for byte. */
  async updateBinary(fileId: string, data: ArrayBuffer, mimeType: string): Promise<{ headRevisionId?: string; md5Checksum?: string }> {
    const guard = await this.authorize(fileId, { edit: true });
    const res = await this.request({
      url: `${UPLOAD}/files/${encodeURIComponent(fileId)}?uploadType=media&keepRevisionForever=true&fields=headRevisionId,md5Checksum`,
      method: 'PATCH',
      headers: { 'Content-Type': mimeType || 'application/octet-stream' },
      body: data,
    }, guard);
    if (res.status !== 200) throw new Error(`Drive updateBinary ${res.status}: ${res.text}`);
    return res.json<{ headRevisionId?: string; md5Checksum?: string }>();
  }

  async getRevision(fileId: string): Promise<{ headRevisionId?: string; modifiedTime?: string; md5Checksum?: string }> {
    const guard = await this.authorize(fileId);
    const res = await this.request({
      url: `${API}/files/${encodeURIComponent(fileId)}?fields=headRevisionId,modifiedTime,md5Checksum`,
    }, guard);
    if (res.status !== 200) throw new Error(`Drive getRevision ${res.status}`);
    return res.json<{ headRevisionId?: string; modifiedTime?: string; md5Checksum?: string }>();
  }

  async createFile(parentId: string, name: string, content: string): Promise<{ id: string; headRevisionId?: string }> {
    const guard = await this.authorize(parentId, { folder: true });
    const boundary = 'gdrive-fod-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const meta = JSON.stringify({ name, parents: [parentId] });
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
      `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--`;
    const res = await this.request({
      url: `${UPLOAD}/files?uploadType=multipart&keepRevisionForever=true&fields=id,headRevisionId`,
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    }, guard);
    if (res.status !== 200) throw new Error(`Drive createFile ${res.status}: ${res.text}`);
    const j = res.json<{ id: string; headRevisionId?: string }>();
    return { id: j.id, headRevisionId: j.headRevisionId };
  }

  async createBinaryFile(
    parentId: string,
    name: string,
    data: ArrayBuffer,
    mimeType: string,
  ): Promise<{ id: string; headRevisionId?: string; md5Checksum?: string }> {
    const guard = await this.authorize(parentId, { folder: true });
    const boundary = 'gdrive-fod-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const meta = JSON.stringify({ name, parents: [parentId] });
    const encoder = new TextEncoder();
    const preamble = encoder.encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
        `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    );
    const epilogue = encoder.encode(`\r\n--${boundary}--`);
    const body = new Uint8Array(preamble.length + data.byteLength + epilogue.length);
    body.set(preamble, 0);
    body.set(new Uint8Array(data), preamble.length);
    body.set(epilogue, preamble.length + data.byteLength);
    const res = await this.request({
      url: `${UPLOAD}/files?uploadType=multipart&keepRevisionForever=true&fields=id,headRevisionId,md5Checksum`,
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: body.buffer,
    }, guard);
    if (res.status !== 200) throw new Error(`Drive createBinaryFile ${res.status}: ${res.text}`);
    const j = res.json<{ id: string; headRevisionId?: string; md5Checksum?: string }>();
    return { id: j.id, headRevisionId: j.headRevisionId, md5Checksum: j.md5Checksum };
  }

  async createDriveFolder(parentId: string, name: string): Promise<{ id: string }> {
    const guard = await this.authorize(parentId, { folder: true });
    const res = await this.request({
      url: `${API}/files?fields=id`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, parents: [parentId], mimeType: 'application/vnd.google-apps.folder' }),
    }, guard);
    if (res.status !== 200) throw new Error(`Drive createDriveFolder ${res.status}: ${res.text}`);
    return { id: res.json<{ id: string }>().id };
  }

  /** Scoped clients enumerate their working subtree. Unscoped clients search
   *  Drive metadata in batches of 30 names per query. */
  async findByNames(names: string[]): Promise<Array<DriveMeta & { parents: string[] }>> {
    if (this.scope) {
      const guard = this.scope.capture();
      const wanted = new Set(names);
      const nodes = await this.subtree(guard.root);
      guard.assertCurrent();
      return nodes.filter(node => !node.isFolder && wanted.has(node.name)).map(node => ({ ...node, parents: node.parents ?? [] }));
    }
    const fields = 'nextPageToken,files(id,name,mimeType,parents,md5Checksum,headRevisionId,modifiedTime,size)';
    const esc = (n: string) => n.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const out: Array<DriveMeta & { parents: string[] }> = [];
    for (let i = 0; i < names.length; i += 30) {
      const ors = names.slice(i, i + 30).map((n) => `name = '${esc(n)}'`).join(' or ');
      let pageToken: string | undefined;
      do {
        const url =
          `${API}/files?q=${q(`(${ors}) and trashed=false and mimeType != '${FOLDER_MIME}'`)}` +
          `&fields=${encodeURIComponent(fields)}&pageSize=1000` +
          (pageToken ? `&pageToken=${pageToken}` : '');
        const res = await this.request({ url });
        if (res.status !== 200) throw new Error(`Drive findByNames ${res.status}: ${res.text}`);
        const j = res.json<{ files?: Array<DriveMeta & { parents?: string[] }>; nextPageToken?: string }>();
        for (const f of j.files ?? []) out.push({ ...f, parents: f.parents ?? [] });
        pageToken = j.nextPageToken;
      } while (pageToken);
    }
    return out;
  }

  /** Current state of an item: absent (permanently deleted or inaccessible), in the
   *  trash, or present with its parents. */
  async fileStatus(fileId: string, report?: ReportDriveRead): Promise<{ gone: true } | { gone: false; parents: string[]; name?: string; mimeType?: string }> {
    const fields = 'trashed,parents,name,mimeType';
    const res = await this.request({ url: `${API}/files/${encodeURIComponent(fileId)}?fields=${fields}` }, undefined,
      report && { report, details: { endpoint: 'GET /drive/v3/files/{fileId}', fields } });
    if (res.status === 404) return { gone: true };
    if (res.status !== 200) throw new Error(`Drive fileStatus ${res.status}: ${res.text}`);
    const j = res.json<{ trashed?: boolean; parents?: string[]; name?: string; mimeType?: string }>();
    return j.trashed ? { gone: true } : { gone: false, parents: j.parents ?? [], name: j.name, ...(j.mimeType ? { mimeType: j.mimeType } : {}) };
  }

  /** Before removing a local copy, check whether the Drive item is still live
   * under the selected root. Transport, auth and root errors remain failures. */
  async isPresentInSyncRoot(fileId: string): Promise<boolean> {
    const guard = this.scope?.capture();
    if (!guard) return !(await this.fileStatus(fileId)).gone;
    try {
      return await this.scope!.authorize(guard, fileId, id => this.rawMetadata(id, guard)) === 'present';
    } catch (error) {
      if (error instanceof DriveItemOutOfScopeError) return false;
      throw error;
    }
  }

  /** Trash one file only if its captured content baseline still matches. Missing
   * baselines/ETags and changed files fail closed. Folders are never trashed here. */
  async trashFile(fileId: string, baseline: DeleteBaseline): Promise<void> {
    const guard = this.scope?.capture();
    if (guard && await this.scope!.authorize(guard, fileId, id => this.rawMetadata(id, guard), { edit: true, allowGone: true }) === 'gone') return;
    // v2 exposes the file ETag. Use it only for a metadata PATCH, never assume
    // a media upload or a folder ETag protects changes to descendant content.
    const url = `https://www.googleapis.com/drive/v2/files/${encodeURIComponent(fileId)}`;
    const current = await this.request({ url: `${url}?fields=etag,headRevisionId,md5Checksum,mimeType,labels/trashed` }, guard);
    if (current.status === 404) return;
    if (current.status !== 200) throw new Error(`Drive deletion metadata ${current.status}`);
    const meta = current.json<{ etag?: string; headRevisionId?: string; md5Checksum?: string; mimeType?: string; labels?: { trashed?: boolean } }>();
    if (meta.labels?.trashed) return;
    // Text uploads/pulls advance the revision without refreshing cached MD5.
    // A captured revision is authoritative; checksum is only a legacy fallback.
    const matches = baseline.headRevisionId ? meta.headRevisionId === baseline.headRevisionId
      : baseline.md5Checksum && meta.md5Checksum === baseline.md5Checksum;
    if (!matches || !meta.etag || meta.etag.startsWith('W/') || isFolder(meta.mimeType ?? '')) {
      throw new DeletionConflictError('Deletion conflict: remote content changed or has no confirmed baseline. The Drive item was preserved.');
    }
    const result = await this.request({ url: `${url}?fields=id`, method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'If-Match': meta.etag },
      body: JSON.stringify({ labels: { trashed: true } }),
    }, guard);
    if (result.status === 412) throw new DeletionConflictError('Deletion conflict: the Drive item changed during deletion and was preserved.');
    if (result.status !== 200 && result.status !== 404) throw new Error(`Drive guarded deletion ${result.status}`);
  }

  /** Moves and/or renames a Drive file/folder: attaches it to `addParentId`
   *  (removing its current parents) and updates its name. On Drive, moving a
   *  folder moves all its content (the children keep this folder as their parent). */
  async moveFile(fileId: string, opts: { name?: string; addParentId: string }): Promise<void> {
    const guard = await this.authorize(fileId, { edit: true });
    await this.authorize(opts.addParentId, { folder: true }, guard);
    const cur = await this.request({ url: `${API}/files/${encodeURIComponent(fileId)}?fields=parents` }, guard);
    if (cur.status !== 200) throw new Error(`Drive moveFile(get parents) ${cur.status}: ${cur.text}`);
    const parents = cur.json<{ parents?: string[] }>().parents ?? [];
    const removeParents = parents.filter((p) => p !== opts.addParentId);
    let url = `${API}/files/${encodeURIComponent(fileId)}?addParents=${encodeURIComponent(opts.addParentId)}&fields=id`;
    if (removeParents.length) url += `&removeParents=${encodeURIComponent(removeParents.join(','))}`;
    const res = await this.request({
      url,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts.name ? { name: opts.name } : {}),
    }, guard);
    if (res.status !== 200) throw new Error(`Drive moveFile ${res.status}: ${res.text}`);
  }
}
