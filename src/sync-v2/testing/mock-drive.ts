import { fingerprint, InvalidListingToken, type Change, type ChangePage, type DriveApi, type FilePage, type RemoteFile } from '../model';

export type ApiOperation = 'account' | 'startToken' | 'list' | 'changes' | 'get' | 'download' | 'allocateId' | 'create' | 'createFolder' | 'upload';
export interface ApiRequest { operation: ApiOperation; id?: string; pageToken?: string }
export class MockApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export interface Revision { contentId: string; bytes: Uint8Array; retained: boolean }
/** Stateful API simulator: actual identities, duplicate names, parent graph,
 * current-state change feed, pagination, retained revisions and injected faults.
 * It models the DriveApi seam, not an HTTP server or proof of live Google semantics. */
export class MockGoogleDrive implements DriveApi {
  readonly files = new Map<string, RemoteFile>();
  readonly revisions = new Map<string, Revision[]>();
  readonly requests: ApiRequest[] = [];
  readonly inaccessible = new Set<string>();
  readonly incompleteFolders = new Set<string>();
  readonly rejectedTokens = new Set<string>();
  readonly rootId = 'root-folder';
  accountId = 'account-1';
  pageSize = 100;
  retentionLimit = 200;
  beforeRequest?: (request: ApiRequest) => Promise<void>;
  afterRequest?: (request: ApiRequest) => Promise<void>;
  private history: { id: string; removed: boolean }[] = [];
  private serial = 0;
  private revision = 0;
  private faults: { operation: ApiOperation; id?: string; when: 'before' | 'after'; error: Error }[] = [];
  constructor() {
    this.files.set(this.rootId, { id: this.rootId, parentId: null, name: 'Working folder', kind: 'folder', contentId: '' });
  }
  persistentDelta(since: number, id?: string) {
    return structuredClone({ meta: { serial: this.serial, revision: this.revision, historyLength: this.history.length,
      accountId: this.accountId, inaccessible: [...this.inaccessible] }, events: this.history.slice(since),
      file: id ? this.files.get(id) : undefined, revision: id ? this.revisions.get(id)?.at(-1) : undefined });
  }
  restore(state: { files: RemoteFile[]; revisions: [string, Revision[]][]; history: { id: string; removed: boolean }[];
    serial: number; revision: number; accountId: string; inaccessible: string[] }): void {
    if (!state.files.some(file => file.id === this.rootId) || !Number.isSafeInteger(state.serial)
      || !Number.isSafeInteger(state.revision)) throw new Error('Invalid saved mock Drive state');
    this.files.clear(); for (const file of state.files) this.files.set(file.id, structuredClone(file));
    this.revisions.clear(); for (const [id, revisions] of state.revisions) this.revisions.set(id, structuredClone(revisions));
    this.history = structuredClone(state.history); this.serial = state.serial; this.revision = state.revision;
    this.accountId = state.accountId; this.inaccessible.clear(); for (const id of state.inaccessible) this.inaccessible.add(id);
  }
  count(operation: ApiOperation, id?: string): number {
    return this.requests.filter(request => request.operation === operation && (id === undefined || request.id === id)).length;
  }
  failNext(operation: ApiOperation, id?: string, when: 'before' | 'after' = 'before', status = 503): void {
    this.faults.push({ operation, id, when, error: new MockApiError(status, `Injected ${operation} failure`) });
  }
  private fault(request: ApiRequest, when: 'before' | 'after'): void {
    const index = this.faults.findIndex(f => f.operation === request.operation && f.when === when && (f.id === undefined || f.id === request.id));
    if (index >= 0) throw this.faults.splice(index, 1)[0].error;
  }
  private async call<T>(request: ApiRequest, apply: () => T | Promise<T>): Promise<T> {
    this.requests.push(structuredClone(request));
    await this.beforeRequest?.(request);
    this.fault(request, 'before');
    const result = await apply();
    this.fault(request, 'after');
    await this.afterRequest?.(request);
    return structuredClone(result);
  }
  private visible(id: string): RemoteFile | undefined {
    const file = this.files.get(id);
    return this.inaccessible.has(id) ? undefined : file;
  }
  private parent(id: string): void {
    const file = this.visible(id);
    if (!file || file.trashed || file.kind !== 'folder') throw new MockApiError(404, 'Parent unavailable');
  }
  private event(id: string, removed = false): void { this.history.push({ id, removed }); }
  folder(name: string, parentId = this.rootId, id = `folder-${++this.serial}`): string {
    this.parent(parentId);
    this.files.set(id, { id, name, parentId, kind: 'folder', contentId: '' });
    this.event(id);
    return id;
  }
  async file(name: string, content: string | Uint8Array, parentId = this.rootId, id = `file-${++this.serial}`): Promise<string> {
    this.parent(parentId);
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    await this.write({ id, name, parentId, kind: 'file', contentId: '' }, bytes, false, true);
    return id;
  }
  private async write(file: RemoteFile, bytes: Uint8Array, retained: boolean, create = false): Promise<RemoteFile> {
    const hash = await fingerprint(bytes);
    // Validate and publish only after the last await: concurrent requests must
    // not pass uniqueness/quota checks against the same predecessor snapshot.
    const current = this.visible(file.id);
    if (create && this.files.has(file.id)) throw new MockApiError(409, 'Identity already exists');
    if (!create && (!current || current.trashed)) throw new MockApiError(404, 'File unavailable');
    if (create) this.parent(file.parentId!);
    const revisions = this.revisions.get(file.id) ?? [];
    if (retained && revisions.filter(r => r.retained).length >= this.retentionLimit) throw new MockApiError(403, 'Revision retention exhausted');
    const value = { ...(create ? file : current!), fingerprint: hash, contentId: `revision-${++this.revision}` };
    revisions.push({ contentId: value.contentId, bytes: new Uint8Array(bytes), retained });
    this.revisions.set(file.id, revisions);
    this.files.set(file.id, value);
    this.event(file.id);
    return value;
  }
  async externalEdit(id: string, content: string | Uint8Array): Promise<void> {
    const file = this.files.get(id);
    if (!file || file.kind !== 'file') throw new MockApiError(404, 'File missing');
    await this.write(file, typeof content === 'string' ? new TextEncoder().encode(content) : content, false);
  }
  move(id: string, parentId: string, name?: string): void {
    this.parent(parentId);
    const file = this.files.get(id);
    if (!file) throw new MockApiError(404, 'File missing');
    this.files.set(id, { ...file, parentId, name: name ?? file.name }); this.event(id);
  }
  remove(id: string, loseAccess = false): void {
    if (loseAccess) this.inaccessible.add(id);
    else { const file = this.files.get(id); if (file) this.files.set(id, { ...file, trashed: true }); }
    this.event(id, true);
  }
  text(id: string): string | undefined {
    const bytes = this.revisions.get(id)?.at(-1)?.bytes;
    return bytes ? new TextDecoder().decode(bytes) : undefined;
  }
  account(): Promise<string> { return this.call({ operation: 'account' }, () => this.accountId); }
  startToken(): Promise<string> { return this.call({ operation: 'startToken' }, () => `c:${this.history.length}`); }
  list(folderId: string, pageToken?: string): Promise<FilePage> {
    return this.call({ operation: 'list', id: folderId, pageToken }, () => {
      this.parent(folderId);
      const offset = pageToken === undefined ? 0 : Number(/^p:(\d+)$/.exec(pageToken)?.[1]);
      if (!Number.isSafeInteger(offset) || this.rejectedTokens.has(pageToken ?? '')) throw new InvalidListingToken();
      const children = [...this.files.values()].filter(f => f.parentId === folderId && !f.trashed && !this.inaccessible.has(f.id)).sort((a, b) => a.id.localeCompare(b.id));
      return { files: children.slice(offset, offset + this.pageSize),
        ...(offset + this.pageSize < children.length ? { nextPageToken: `p:${offset + this.pageSize}` } : {}),
        ...(this.incompleteFolders.has(folderId) ? { incomplete: true } : {}) };
    });
  }
  changes(pageToken: string): Promise<ChangePage> {
    return this.call({ operation: 'changes', pageToken }, () => {
      const offset = Number(/^c:(\d+)$/.exec(pageToken)?.[1]);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.history.length || this.rejectedTokens.has(pageToken)) throw new MockApiError(410, 'Invalid change token');
      const slice = this.history.slice(offset, offset + this.pageSize);
      const changes: Change[] = slice.map(entry => {
        const file = this.visible(entry.id);
        return !file || file.trashed ? { id: entry.id, removed: true }
          : { id: entry.id, removed: false, file: structuredClone(file) };
      });
      return { changes, ...(offset + slice.length < this.history.length ? { nextPageToken: `c:${offset + slice.length}` }
        : { newStartPageToken: `c:${this.history.length}` }) };
    });
  }
  get(id: string): Promise<RemoteFile | undefined> { return this.call({ operation: 'get', id }, () => this.visible(id)); }
  download(id: string, contentId: string): Promise<Uint8Array> {
    return this.call({ operation: 'download', id }, () => {
      const file = this.visible(id);
      if (!file || file.trashed) throw new MockApiError(404, 'File unavailable');
      // A head read can race a remote edit. Refuse a different generation.
      if (file.contentId !== contentId) throw new MockApiError(412, 'Content changed');
      const data = this.revisions.get(id)?.at(-1)?.bytes;
      if (!data) throw new MockApiError(404, 'No blob content');
      return new Uint8Array(data);
    });
  }
  allocateId(): Promise<string> { return this.call({ operation: 'allocateId' }, () => `allocated-${++this.serial}`); }
  create(file: RemoteFile, bytes: Uint8Array, keepRevisionForever: true): Promise<RemoteFile> {
    return this.call({ operation: 'create', id: file.id }, () => {
      if (this.files.has(file.id)) throw new MockApiError(409, 'Identity already exists');
      this.parent(file.parentId!);
      return this.write(file, bytes, keepRevisionForever, true);
    });
  }
  createFolder(file: RemoteFile): Promise<RemoteFile> {
    return this.call({ operation: 'createFolder', id: file.id }, () => {
      if (this.files.has(file.id)) throw new MockApiError(409, 'Identity already exists');
      this.parent(file.parentId!);
      const value: RemoteFile = { ...file, kind: 'folder', contentId: '' };
      this.files.set(file.id, value); this.event(file.id);
      return value;
    });
  }
  upload(id: string, bytes: Uint8Array, keepRevisionForever: true): Promise<RemoteFile> {
    return this.call({ operation: 'upload', id }, () => {
      const file = this.visible(id);
      if (!file || file.trashed) throw new MockApiError(404, 'File unavailable');
      return this.write(file, bytes, keepRevisionForever);
    });
  }
}
