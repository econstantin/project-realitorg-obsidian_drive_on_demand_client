import { fingerprint, InvalidListingToken, type DriveApi, type RemoteFile, type FilePage, type ChangePage } from '../model';
import type { ArtifactStore, ContentReference } from '../artifacts';
export interface HttpRequest { url: string; method?: string; headers?: Record<string, string>; body?: string | ArrayBuffer; maxResponseBytes?: number; signal?: AbortSignal }
export interface HttpResponse { status: number; json: unknown; arrayBuffer: ArrayBuffer; headers?: Record<string, string> }
export type Http = (request: HttpRequest) => Promise<HttpResponse>;
interface GoogleFile { id?: string; name?: string; mimeType?: string; parents?: string[]; headRevisionId?: string; version?: string; sha256Checksum?: string; trashed?: boolean; driveId?: string; size?: string }
const API = 'https://www.googleapis.com/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,mimeType,parents,headRevisionId,version,sha256Checksum,trashed,driveId,size';
const CHUNK = 1024 * 1024;
function header(response: HttpResponse, name: string): string | undefined { return Object.entries(response.headers ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]; }
async function* uploadChunks(source: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  let buffer = new Uint8Array(CHUNK); let used = 0;
  for await (const bytes of source) for (let at = 0; at < bytes.length;) {
    const count = Math.min(CHUNK - used, bytes.length - at); buffer.set(bytes.subarray(at, at + count), used); used += count; at += count;
    if (used === CHUNK) { yield buffer; buffer = new Uint8Array(CHUNK); used = 0; }
  }
  if (used) yield buffer.slice(0, used);
}
export class GoogleDriveApi implements DriveApi {
  constructor(private http: Http, private token: () => Promise<string>, readonly rootId: string) {
    if (!/^[\w-]+$/.test(rootId) || rootId === 'root') throw new Error('Select a real disposable Drive folder ID');
  }
  private async send(url: string, method = 'GET', body?: string | ArrayBuffer, type?: string): Promise<HttpResponse> {
    const result = await this.http({ url, method, body, headers: { Authorization: `Bearer ${await this.token()}`, ...(type ? { 'Content-Type': type } : {}) } });
    if (result.status < 200 || result.status >= 300) throw new Error(`Google Drive request failed (${result.status}); work remains pending`);
    return result;
  }
  private file(value: GoogleFile): RemoteFile {
    if (!value.id || typeof value.name !== 'string' || !value.mimeType) throw new Error('Incomplete Drive metadata');
    const kind = value.mimeType === FOLDER ? 'folder' : value.mimeType.startsWith('application/vnd.google-apps.') ? 'unsupported' : 'file';
    const contentId = value.headRevisionId ?? value.sha256Checksum ?? value.version ?? (kind !== 'file' ? '' : undefined);
    if (contentId === undefined || (value.parents?.length ?? 0) > 1) throw new Error('Ambiguous Drive identity');
    const size = value.size === undefined ? undefined : Number(value.size);
    if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) throw new Error('Invalid Drive content size');
    return { id: value.id, name: value.name, parentId: value.parents?.[0] ?? null, kind, contentId,
      ...(value.sha256Checksum ? { fingerprint: `sha256:${value.sha256Checksum.toLowerCase()}` } : {}), trashed: value.trashed, size };
  }
  async account(): Promise<string> {
    const result = await this.send(`${API}/about?fields=user(permissionId)`); const value = result.json as { user?: { permissionId?: string } };
    if (!value.user?.permissionId) throw new Error('Drive did not identify the connected account');
    const root = (await this.send(`${API}/files/root?fields=id`)).json as { id?: string };
    if (!root.id || root.id === this.rootId) throw new Error('Choose a disposable folder below My Drive, not the account root');
    return value.user.permissionId;
  }
  async startToken(): Promise<string> {
    const value = (await this.send(`${API}/changes/startPageToken`)).json as { startPageToken?: string };
    if (!value.startPageToken) throw new Error('Drive omitted start token'); return value.startPageToken;
  }
  async get(id: string): Promise<RemoteFile | undefined> {
    if (!/^[\w-]+$/.test(id)) throw new Error('Invalid Drive identity');
    const response = await this.http({ url: `${API}/files/${id}?fields=${encodeURIComponent(FIELDS)}`, headers: { Authorization: `Bearer ${await this.token()}` } });
    if (response.status === 404) return undefined;
    if (response.status !== 200) throw new Error(`Drive metadata failed (${response.status})`);
    const raw = response.json as GoogleFile;
    if (raw.id !== id) throw new Error('Drive metadata identity mismatch');
    if (id === this.rootId && raw.driveId) throw new Error('Shared-drive roots are not qualified in this desktop lab build');
    return this.file(raw);
  }
  private async guard(id: string, mutation = false): Promise<RemoteFile> {
    if (mutation && id === this.rootId) throw new Error('Working root mutation refused');
    const root = await this.get(this.rootId);
    if (!root || root.trashed || root.kind !== 'folder') throw new Error('Working folder unavailable');
    const seen = new Set<string>(); let current = id; let target: RemoteFile | undefined;
    while (current !== this.rootId) {
      if (seen.has(current) || seen.size >= 128) throw new Error('Unsafe Drive ancestry'); seen.add(current);
      const file = await this.get(current);
      if (!file || file.trashed || !file.parentId || (target && file.kind !== 'folder')) throw new Error('Drive item outside working folder or unavailable');
      target ??= file; current = file.parentId;
    }
    return target ?? root;
  }
  async list(id: string, page?: string): Promise<FilePage> {
    await this.guard(id);
    const query = new URLSearchParams({ q: `'${id}' in parents and trashed = false`, fields: `files(${FIELDS}),nextPageToken,incompleteSearch`, pageSize: '200', spaces: 'drive' });
    if (page) query.set('pageToken', page);
    const response = await this.http({ url: `${API}/files?${query}`, headers: { Authorization: `Bearer ${await this.token()}` } });
    const error = response.json as { error?: { message?: string; errors?: { location?: string; reason?: string }[] } };
    if (page && response.status === 400 && (error.error?.errors?.some(item => item.location === 'pageToken' || item.reason === 'invalidPageToken') || /page.?token|invalid.*token/i.test(error.error?.message ?? ''))) throw new InvalidListingToken();
    if (response.status !== 200) throw new Error(`Google Drive listing failed (${response.status}); saved work remains pending`);
    const value = response.json as { files?: GoogleFile[]; nextPageToken?: string; incompleteSearch?: boolean };
    if (!Array.isArray(value.files)) throw new Error('Incomplete Drive listing response');
    return { files: value.files.map(file => this.file(file)), nextPageToken: value.nextPageToken, incomplete: value.incompleteSearch };
  }
  async changes(page: string): Promise<ChangePage> {
    const query = new URLSearchParams({ pageToken: page, includeRemoved: 'true', spaces: 'drive', pageSize: '200', fields: `changes(fileId,removed,file(${FIELDS})),nextPageToken,newStartPageToken` });
    const value = (await this.send(`${API}/changes?${query}`)).json as { changes?: { fileId: string; removed?: boolean; file?: GoogleFile }[]; nextPageToken?: string; newStartPageToken?: string };
    if (!Array.isArray(value.changes)) throw new Error('Incomplete Drive changes response');
    return { changes: value.changes.map(change => ({ id: change.fileId, removed: Boolean(change.removed), file: change.file ? this.file(change.file) : undefined })), nextPageToken: value.nextPageToken, newStartPageToken: value.newStartPageToken };
  }
  async download(id: string, contentId: string): Promise<Uint8Array> {
    const before = await this.guard(id);
    if (before.contentId !== contentId || before.kind !== 'file') throw new Error('Drive download generation changed');
    const bytes = new Uint8Array((await this.send(`${API}/files/${id}?alt=media`)).arrayBuffer);
    const after = await this.guard(id);
    if (after.contentId !== contentId || after.id !== before.id || after.parentId !== before.parentId || after.name !== before.name || after.kind !== before.kind || (before.fingerprint && await fingerprint(bytes) !== before.fingerprint)) throw new Error('Drive download changed or checksum mismatch');
    return bytes;
  }
  async downloadTo(id: string, contentId: string, artifacts: ArtifactStore, signal?: AbortSignal): Promise<ContentReference> {
    const before = await this.guard(id);
    if (before.contentId !== contentId || before.kind !== 'file' || before.size === undefined) throw new Error('Drive download generation/size unavailable');
    const http = this.http; const token = this.token; const size = before.size;
    async function* ranges(): AsyncIterable<Uint8Array> {
      for (let offset = 0; offset < size; offset += CHUNK) {
        signal?.throwIfAborted(); const end = Math.min(size - 1, offset + CHUNK - 1);
        const response = await http({ url: `${API}/files/${id}?alt=media`, maxResponseBytes: end - offset + 1, signal, headers: { Authorization: `Bearer ${await token()}`, Range: `bytes=${offset}-${end}` } });
        if (response.status !== 206 || header(response, 'Content-Range') !== `bytes ${offset}-${end}/${size}` || response.arrayBuffer.byteLength !== end - offset + 1) throw new Error('Drive did not return the requested bounded content range');
        yield new Uint8Array(response.arrayBuffer);
      }
    }
    const content = await artifacts.put(ranges());
    try {
      signal?.throwIfAborted(); const after = await this.guard(id);
      if (after.contentId !== contentId || after.parentId !== before.parentId || after.name !== before.name || after.kind !== before.kind
        || (before.fingerprint && content.fingerprint !== before.fingerprint)) throw new Error('Drive download changed or checksum mismatch');
      return content;
    } catch (error) { await artifacts.remove(content); throw error; }
  }
  async allocateId(): Promise<string> {
    const value = (await this.send(`${API}/files/generateIds?count=1&space=drive&type=files`)).json as { ids?: string[] };
    if (value.ids?.length !== 1) throw new Error('Drive omitted allocated identity'); return value.ids[0];
  }
  private async uploadRequest(file: RemoteFile, bytes: Uint8Array, create: boolean): Promise<RemoteFile> {
    if (bytes.length > 5 * 1024 * 1024) throw new Error('Large uploads require the resumable artifact protocol');
    if (file.id === this.rootId || !file.parentId || file.kind !== 'file') throw new Error('Unsafe upload identity');
    await this.guard(create ? file.parentId : file.id, !create);
    const boundary = `v2-${crypto.randomUUID()}`;
    const metadata = create ? { id: file.id, name: file.name, parents: [file.parentId] } : {};
    const first = new TextEncoder().encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`);
    const last = new TextEncoder().encode(`\r\n--${boundary}--\r\n`); const body = new Uint8Array(first.length + bytes.length + last.length);
    body.set(first); body.set(bytes, first.length); body.set(last, first.length + bytes.length);
    const url = `https://www.googleapis.com/upload/drive/v3/files${create ? '' : `/${file.id}`}?uploadType=multipart&keepRevisionForever=true&fields=${encodeURIComponent(FIELDS)}`;
    const result = this.file((await this.send(url, create ? 'POST' : 'PATCH', body.buffer, `multipart/related; boundary=${boundary}`)).json as GoogleFile);
    if (result.id !== file.id || result.name !== file.name || result.parentId !== file.parentId) throw new Error('Drive upload response identity mismatch');
    return result;
  }
  async uploadArtifact(file: RemoteFile, content: ContentReference, artifacts: ArtifactStore, options: {
    create: boolean; session?: string; saveSession: (session: string | undefined) => Promise<void>; signal?: AbortSignal;
  }): Promise<RemoteFile> {
    if (content.size <= 5 * 1024 * 1024) return this.uploadRequest(file, await artifacts.read(content), options.create);
    if (file.kind !== 'file' || file.id === this.rootId || !file.parentId) throw new Error('Unsafe upload identity');
    await artifacts.verify(content); await this.guard(options.create ? file.parentId : file.id, !options.create);
    const validSession = (url: string): string => {
      const parsed = new URL(url);
      if (parsed.origin !== 'https://www.googleapis.com' || !/^\/upload\/drive\/v3\/files(?:\/[\w-]+)?$/.test(parsed.pathname) || parsed.username || parsed.password) throw new Error('Invalid upload session');
      return url;
    };
    const request = async (url: string, body: ArrayBuffer, range: string): Promise<HttpResponse> => {
      options.signal?.throwIfAborted();
      return this.http({ url: validSession(url), method: 'PUT', body, signal: options.signal, headers: { Authorization: `Bearer ${await this.token()}`, 'Content-Type': 'application/octet-stream', 'Content-Range': range } });
    };
    const accepted = (response: HttpResponse): number => {
      const range = header(response, 'Range'); const match = range ? /^bytes=0-(\d+)$/.exec(range) : undefined;
      if (range && !match) throw new Error('Invalid upload progress');
      const offset = match ? Number(match[1]) + 1 : 0;
      if (!Number.isSafeInteger(offset) || offset > content.size) throw new Error('Invalid upload progress');
      return offset;
    };
    let session = options.session; let offset = 0;
    if (session) {
      const status = await request(session, new ArrayBuffer(0), `bytes */${content.size}`);
      if (status.status === 200 || status.status === 201) return this.file(status.json as GoogleFile);
      if (status.status === 404) { session = undefined; await options.saveSession(undefined); }
      else if (status.status === 308) offset = accepted(status);
      else throw new Error(`Upload status verification failed (${status.status})`);
    }
    if (!session) {
      options.signal?.throwIfAborted();
      const url = `https://www.googleapis.com/upload/drive/v3/files${options.create ? '' : `/${file.id}`}?uploadType=resumable&keepRevisionForever=true&fields=${encodeURIComponent(FIELDS)}`;
      const response = await this.http({ url, method: options.create ? 'POST' : 'PATCH', body: JSON.stringify(options.create ? { id: file.id, name: file.name, parents: [file.parentId] } : {}),
        headers: { Authorization: `Bearer ${await this.token()}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'application/octet-stream', 'X-Upload-Content-Length': String(content.size) } });
      const location = header(response, 'Location');
      if (response.status !== 200 || !location) throw new Error(`Upload initiation failed (${response.status})`);
      session = validSession(location); await options.saveSession(session);
    }
    for await (const bytes of uploadChunks(artifacts.open(content, offset))) {
      const response = await request(session, bytes.buffer as ArrayBuffer, `bytes ${offset}-${offset + bytes.length - 1}/${content.size}`);
      if (response.status === 200 || response.status === 201) {
        if (offset + bytes.length !== content.size) throw new Error('Upload completed before the captured generation was sent');
        return this.file(response.json as GoogleFile);
      }
      if (response.status !== 308) throw new Error(`Upload interrupted (${response.status}); saved session will be verified`);
      const next = accepted(response);
      if (next !== offset + bytes.length) throw new Error('Upload progress requires a fresh status probe');
      offset = next;
    }
    throw new Error('Upload completion remains uncertain; verify saved session');
  }
  create(file: RemoteFile, bytes: Uint8Array, _retained: true) { return this.uploadRequest(file, bytes, true); }
  async upload(id: string, bytes: Uint8Array, _retained: true): Promise<RemoteFile> { return this.uploadRequest(await this.guard(id, true), bytes, false); }
  async createFolder(file: RemoteFile): Promise<RemoteFile> {
    if (!file.parentId || file.id === this.rootId) throw new Error('Unsafe folder create'); await this.guard(file.parentId);
    return this.file((await this.send(`${API}/files?fields=${encodeURIComponent(FIELDS)}`, 'POST', JSON.stringify({ id: file.id, name: file.name, parents: [file.parentId], mimeType: FOLDER }), 'application/json')).json as GoogleFile);
  }
}
