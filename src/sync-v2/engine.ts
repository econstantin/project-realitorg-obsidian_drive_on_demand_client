import {
  errorMessage, fingerprint, included, pathKey, safeName, sameBinding, InvalidListingToken,
  type Baseline, type Binding, type Change, type Conflict, type DriveApi, type FolderReceipt,
  type LocalIntent, type LocalMetadata, type Observation, type RemoteFile, type Status, type VaultApi, type Work,
} from './model';
import type { ContentReference } from './artifacts';
import { reconcile } from './reconcile';
import { SyncStore, type Transaction } from './store';

interface SyncOptions { signal?: AbortSignal; onStatus?: (status: Status) => void; fullCheck?: boolean }
interface EngineOptions { now?: () => number; concurrency?: number; notesOnly?: boolean; configDir: string }
class Cancelled extends Error { constructor() { super('Sync cancelled'); } }
const membershipUncertain = 'Drive membership is uncertain; preserve device content';
const freshFolder = (id: string, path: string): FolderReceipt => ({ id, path, complete: false, attempts: 0, retryAt: 0 });
/** Single operation owner, durable per-folder receipts and per-file intent.
 * No dependency on, or invocation of, the old sync implementation. */
export class SyncEngineV2 {
  private binding: Binding;
  private options: Required<EngineOptions>;
  private listeners = new Set<(status: Status) => void>();
  private active?: { promise: Promise<Status>; controller: AbortController; fullCheck: boolean };
  private status: Status = { phase: 'idle', foldersComplete: 0, foldersPending: 0, pending: 0, completed: 0, conflicts: 0, activeRequests: [] };
  private requests = new Map<symbol, string>();
  private scanned = false;
  private needsPass = false;
  private observationTickets = new Map<string, number>();
  private writeEpochs = new Map<string, number>();
  private captureQueue: Promise<unknown> = Promise.resolve();
  private localCaptures = new Map<string, { version: number; promise: Promise<void> }>();
  constructor(private store: SyncStore, private drive: DriveApi, private vault: VaultApi, binding: Binding, options: EngineOptions) {
    if (!sameBinding(store.get<Binding>('binding')!, binding)) throw new Error('Engine/store binding mismatch');
    this.binding = structuredClone(binding);
    this.options = { now: options.now ?? Date.now, concurrency: options.concurrency ?? 3, notesOnly: options.notesOnly ?? false, configDir: options.configDir };
    if (!this.options.configDir || !this.options.configDir.split('/').every(safeName)) throw new Error('Invalid vault configuration path');
    if (!Number.isSafeInteger(this.options.concurrency) || this.options.concurrency < 1 || this.options.concurrency > 16) throw new Error('Invalid transfer concurrency');
    this.refreshStatus();
  }
  snapshot(): Status { return structuredClone(this.status); }
  subscribe(listener: (status: Status) => void): () => void {
    this.listeners.add(listener); this.deliver(listener);
    return () => { this.listeners.delete(listener); };
  }
  private deliver(listener: (status: Status) => void): void {
    // A detached or broken UI cannot turn successful durable work into failure.
    try { listener(this.snapshot()); } catch { /* subscriber failure is isolated */ }
  }
  private refreshStatus(phase = this.status.phase): void {
    this.status = { phase, foldersComplete: this.store.count('receipt:'), foldersPending: this.store.count('folder:'),
      pending: this.store.count('work:') + this.store.count('local:') + this.store.count('capturePending:'), completed: this.store.get<number>('completed') ?? 0,
      conflicts: this.store.count('conflict:'), activeRequests: [...this.requests.values()] };
    for (const listener of this.listeners) this.deliver(listener);
  }
  private check(): void { if (this.active?.controller.signal.aborted) throw new Cancelled(); }
  private async request<T>(label: string, invoke: () => Promise<T>): Promise<T> {
    this.check();
    const id = Symbol(label); this.requests.set(id, label); this.refreshStatus();
    try { const result = await invoke(); this.check(); return result; }
    finally { this.requests.delete(id); this.refreshStatus(); }
  }
  sync(options: SyncOptions = {}): Promise<Status> {
    if (options.signal?.aborted) return Promise.reject(new Cancelled());
    if (this.active && (this.active.controller.signal.aborted || (options.fullCheck && !this.active.fullCheck))) return this.afterActive(options);
    const owner = !this.active;
    if (!this.active) {
      const controller = new AbortController();
      const promise = Promise.resolve().then(() => this.run(Boolean(options.fullCheck)));
      const run = { controller, promise, fullCheck: Boolean(options.fullCheck) };
      this.active = run;
      void promise.finally(() => { if (this.active === run) this.active = undefined; }).catch(() => undefined);
    }
    const run = this.active;
    const unsubscribe = options.onStatus ? this.subscribe(options.onStatus) : () => {};
    return new Promise<Status>((resolve, reject) => {
      const cleanup = () => { unsubscribe(); options.signal?.removeEventListener('abort', abort); };
      const abort = () => { if (owner) run.controller.abort(); cleanup(); reject(new Cancelled()); };
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      void run.promise.then(result => { cleanup(); resolve(result); }, error => { cleanup(); reject(error instanceof Error ? error : new Error(errorMessage(error))); });
    });
  }
  private afterActive(options: SyncOptions): Promise<Status> {
    const run = this.active!;
    return new Promise<Status>((resolve, reject) => {
      let cancelled = false;
      const unsubscribe = options.onStatus ? this.subscribe(options.onStatus) : () => {};
      const cleanup = () => { unsubscribe(); options.signal?.removeEventListener('abort', abort); };
      const abort = () => { cancelled = true; cleanup(); reject(new Cancelled()); };
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      const resume = () => {
        cleanup();
        if (!cancelled) void this.sync(options).then(resolve, reject);
      };
      void run.promise.then(resume, resume);
    });
  }
  async whenIdle(): Promise<void> {
    while (this.active) await this.active.promise.then(() => undefined, () => undefined);
  }
  /** Host observers await this acknowledgement; debounce scheduling, not intent. */
  observeLocal(path: string): Promise<void> {
    if (!included(path, this.options.configDir)) return Promise.resolve();
    const existing = this.localCaptures.get(path);
    if (existing) { existing.version++; return existing.promise; }
    const entry = { version: 0, promise: Promise.resolve() };
    this.localCaptures.set(path, entry);
    // Persist admission before waiting for the bounded capture slot. This marker
    // recovers an edit even if its size/mtime does not change before restart.
    const admitted = this.store.transact(tx => tx.put(`capturePending:${path}`, { path }));
    void admitted.catch(() => undefined);
    entry.promise = this.captureQueue.then(async () => {
      try {
        await admitted;
        for (;;) {
          const version = entry.version;
          await this.captureLocal(path);
          await this.store.transact(tx => { if (version === entry.version) tx.delete(`capturePending:${path}`); });
          this.refreshStatus();
          if (version === entry.version) break;
        }
      } catch (error) {
        this.check();
        // A poisoned store rejects this write and stops its binding. File errors
        // retain admission for retry without blocking another capture slot.
        await this.store.transact(tx => tx.put(`scanIssue:${path}`, { path, error: errorMessage(error) }));
        this.refreshStatus();
      } finally { this.localCaptures.delete(path); }
    });
    this.captureQueue = entry.promise.catch(() => undefined);
    return entry.promise;
  }
  private async captureLocal(path: string): Promise<void> {
    const epoch = this.writeEpochs.get(path) ?? 0;
    const ticket = (this.observationTickets.get(path) ?? 0) + 1;
    this.observationTickets.set(path, ticket);
    const metadata = await this.vault.stat(path);
    if (!metadata) { await this.store.transact(tx => tx.delete(`scanIssue:${path}`)); return; }
    const content = await this.captureContent(path);
    if (!content) return;
    const hash = content.fingerprint;
    if (this.observationTickets.get(path) !== ticket || (this.writeEpochs.get(path) ?? 0) !== epoch) { await this.releaseUnused([content]); return this.captureLocal(path); }
    let retry = false;
    const released: ContentReference[] = [content];
    await this.store.transact(tx => {
      if ((this.writeEpochs.get(path) ?? 0) !== epoch) { retry = true; return; }
      if (this.observationTickets.get(path) !== ticket) return;
      tx.delete(`scanIssue:${path}`);
      const ids = tx.get<string[]>(`path:${pathKey(path)}`) ?? [];
      const driveId = ids.length === 1 ? ids[0] : tx.get<string>(`baselinePath:${pathKey(path)}`);
      const baseline = driveId ? tx.get<Baseline>(`base:${driveId}`) : undefined;
      const queuedId = tx.get<string>(`queued:${pathKey(path)}`);
      const queued = queuedId ? tx.get<Work>(`work:${queuedId}`) : undefined;
      const segments = path.split('/');
      for (let depth = 1; depth <= segments.length; depth++) {
        const projection = segments.slice(0, depth).join('/');
        const aliasKey = `localPaths:${pathKey(projection)}`;
        const aliases = tx.get<string[]>(aliasKey) ?? [];
        if (!aliases.includes(projection)) tx.put(aliasKey, [...aliases, projection]);
        if (aliases.some(alias => alias !== projection)) tx.put(`conflict:${projection}`, { path: projection, reason: 'Ambiguous local path aliases' } satisfies Conflict);
      }
      tx.put(`metadata:${path}`, metadata);
      const latest = tx.get<LocalIntent>(`local:${path}`);
      if (latest) released.push(latest.content);
      // Observing clean baseline bytes is not a new edit. In particular, an
      // interrupted download must not later upload those historical bytes.
      if (hash === baseline?.localFingerprint && queued?.kind !== 'upload' && queued?.kind !== 'create') {
        tx.delete(`local:${path}`); return;
      }
      if (latest?.fingerprint === hash) return;
      const generation = (tx.get<number>(`generation:${path}`) ?? 0) + 1;
      tx.put(`generation:${path}`, generation);
      tx.put(`local:${path}`, { path, driveId, metadata, content, fingerprint: hash, generation } satisfies LocalIntent);
    });
    await this.releaseUnused(released);
    if (retry) return this.captureLocal(path);
    this.refreshStatus();
  }
  private async downloadContent(id: string, version: string): Promise<ContentReference> {
    let content: ContentReference | undefined;
    try {
      return await this.request(`download:${id}`, async () => {
        content = this.drive.downloadTo
          ? await this.drive.downloadTo(id, version, this.vault.artifacts, this.active?.controller.signal)
          : await this.vault.artifacts.put(await this.drive.download(id, version));
        return content;
      });
    } catch (error) { if (content) await this.releaseUnused([content]); throw error; }
  }
  private async captureContent(path: string): Promise<ContentReference | undefined> {
    if (this.vault.capture) return this.vault.capture(path);
    const bytes = await this.vault.read(path);
    return bytes ? this.vault.artifacts.put(bytes) : undefined;
  }
  private async currentFingerprint(path: string): Promise<string | null> {
    if (this.vault.currentFingerprint) return this.vault.currentFingerprint(path);
    const bytes = await this.vault.read(path); return bytes ? fingerprint(bytes) : null;
  }
  private async releaseUnused(references: readonly (ContentReference | undefined)[]): Promise<void> {
    for (const ref of new Map(references.filter((value): value is ContentReference => Boolean(value)).map(value => [value.id, value])).values()) {
      if (this.store.referencesContent(ref.id)) continue;
      try { await this.vault.artifacts.remove(ref); }
      catch (error) { await this.store.transact(tx => tx.put(`cleanup:${ref.id}`, { content: ref, error: errorMessage(error) })); }
    }
  }
  private async retryCleanup(): Promise<void> {
    for (const [key, job] of this.store.entries<{ content: ContentReference }>('cleanup:', 100)) {
      await this.store.transact(tx => tx.delete(key));
      await this.releaseUnused([job.content]);
    }
  }
  private async scanLocal(full: boolean): Promise<void> {
    const previousIssues = this.store.entries<{ path: string; listing?: boolean }>('scanIssue:').filter(([, issue]) => issue.listing);
    const listingIssues = new Set<string>();
    for (const metadata of await this.vault.list()) {
      this.check();
      if (!included(metadata.path, this.options.configDir)) continue;
      if (metadata.error) {
        listingIssues.add(metadata.path);
        await this.store.transact(tx => tx.put(`scanIssue:${metadata.path}`, { path: metadata.path, error: metadata.error, listing: true })); continue;
      }
      if (this.localCaptures.has(metadata.path)) continue;
      const previous = this.store.get<LocalMetadata>(`metadata:${metadata.path}`);
      if (full || !previous || previous.size !== metadata.size || previous.mtime !== metadata.mtime) await this.observeLocal(metadata.path);
    }
    await this.store.transact(tx => { for (const [key, issue] of previousIssues) if (!listingIssues.has(issue.path) && tx.get<{ listing?: boolean }>(key)?.listing) tx.delete(key); });
    this.scanned = true;
  }
  private async boundary(id: string, expectedPath?: string): Promise<RemoteFile> {
    const root = await this.request(`metadata:${this.binding.rootId}`, () => this.drive.get(this.binding.rootId));
    if (!root || root.trashed || root.kind !== 'folder') throw new Error('Working folder unavailable');
    const seen = new Set<string>();
    let current = id;
    let target: RemoteFile | undefined;
    const names: string[] = [];
    while (current !== this.binding.rootId) {
      if (seen.has(current) || seen.size >= 128) throw new Error('Invalid Drive ancestry');
      seen.add(current);
      const file = await this.request(`metadata:${current}`, () => this.drive.get(current));
      if (!file || file.trashed || !file.parentId) throw new Error('Drive item unavailable');
      if (!safeName(file.name)) throw new Error('Invalid Drive path');
      names.push(file.name.normalize('NFC'));
      if (!target) target = file;
      else if (file.kind !== 'folder') throw new Error('Invalid Drive parent');
      current = file.parentId;
    }
    if (expectedPath !== undefined && names.reverse().join('/') !== expectedPath) throw new Error('Drive projection changed');
    return target ?? root;
  }
  private async run(full: boolean): Promise<Status> {
    try {
      if (await this.request('account', () => this.drive.account()) !== this.binding.accountId) throw new Error('Connected account differs from sync binding');
      await this.retryCleanup();
      if (!this.scanned || full || this.store.entries<{ listing?: boolean }>('scanIssue:').some(([, issue]) => issue.listing)) await this.scanLocal(full);
      {
        const pending = new Set([...this.store.keys('scanIssue:').map(key => key.slice('scanIssue:'.length)), ...this.store.keys('capturePending:').map(key => key.slice('capturePending:'.length))]);
        // Live captures have their own durable admission and cancellation scope.
        // Joining one here can deadlock a capture waiting for executor publication.
        for (const path of pending) if (!this.localCaptures.has(path) && !this.store.get<{ listing?: boolean }>(`scanIssue:${path}`)?.listing) await this.observeLocal(path);
      }
      const previousCursor = this.store.get<string>('cursor');
      if (!previousCursor) {
        await this.boundary(this.binding.rootId);
        const cursor = await this.request('startToken', () => this.drive.startToken());
        await this.store.transact(tx => { tx.put('cursor', cursor); tx.put(`folder:${this.binding.rootId}`, freshFolder(this.binding.rootId, '')); });
      }
      this.refreshStatus('discovering');
      if (full && previousCursor) {
        const cursor = await this.request('startToken', () => this.drive.startToken());
        await this.store.transact(tx => {
          const receipts = [...this.store.entries<FolderReceipt>('receipt:'), ...this.store.entries<FolderReceipt>('folder:')];
          for (const [, receipt] of receipts) this.schedule(tx, receipt.id, receipt.path, true);
          tx.put('cursor', cursor);
        });
      }
      await this.feed();
      if (await this.discover()) { await this.feed(); await this.discover(); }
      for (let turn = 0; turn < 128; turn++) {
        this.needsPass = false;
        await this.plan();
        this.refreshStatus('transferring');
        await this.execute();
        if (!this.needsPass) break;
        this.refreshStatus('discovering');
        await this.discover();
      }
      this.refreshStatus(this.store.count('folder:') || this.store.count('work:') || this.store.count('conflict:') || this.store.count('local:') || this.store.count('scanIssue:') || this.store.count('capturePending:') ? 'blocked' : 'idle');
      return this.snapshot();
    } catch (error) {
      // Persistence uncertainty is fatal for this open store; never keep working
      // against memory that may differ from its durable state.
      this.status = { ...this.status, phase: error instanceof Cancelled ? 'cancelled' : 'failed', activeRequests: [...this.requests.values()] };
      for (const listener of this.listeners) this.deliver(listener);
      throw error;
    }
  }
  private async drain(tasks: Promise<void>[]): Promise<void> {
    const results = await Promise.allSettled(tasks);
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason as unknown;
  }
  private schedule(tx: Transaction, id: string, path: string, force = false): void {
    const pending = tx.get<FolderReceipt>(`folder:${id}`);
    if (!force && pending && pending.path === path && pending.nextPageToken === undefined) return;
    for (const key of this.store.keys(`listing:${id}:`)) {
      tx.delete(key); tx.delete(`listedBy:${key.slice(`listing:${id}:`.length)}:${id}`);
    }
    for (const key of this.store.keys(`blocked:${id}:`)) tx.delete(key);
    tx.delete(`receipt:${id}`); tx.put(`folder:${id}`, freshFolder(id, path));
  }
  private record(tx: Transaction, file: RemoteFile, path: string): void {
    const previous = tx.get<Observation>(`remote:${file.id}`);
    if (previous && previous.path !== path) {
      const oldIds = tx.get<string[]>(`path:${pathKey(previous.path)}`) ?? [];
      tx.put(`path:${pathKey(previous.path)}`, oldIds.filter(id => id !== file.id));
    }
    if (previous?.file.parentId && previous.file.parentId !== file.parentId) tx.delete(`member:${previous.file.parentId}:${file.id}`);
    if (file.parentId) tx.put(`member:${file.parentId}:${file.id}`, true);
    for (const candidate of new Set([path, previous?.path].filter((value): value is string => value !== undefined))) {
      if (tx.get<Conflict>(`conflict:${candidate}`)?.reason === membershipUncertain) tx.delete(`conflict:${candidate}`);
    }
    const key = `path:${pathKey(path)}`;
    const ids = tx.get<string[]>(key) ?? [];
    if (!ids.includes(file.id)) tx.put(key, [...ids, file.id]);
    tx.put(`remote:${file.id}`, { file, path } satisfies Observation);
    if (file.kind === 'file' && (!previous || previous.file.contentId !== file.contentId || previous.path !== path || previous.unavailable)) tx.put(`dirty:${file.id}`, true);
  }
  private async feed(): Promise<void> {
    let cursor = this.store.get<string>('cursor')!;
    const visited = new Set<string>();
    for (;;) {
      if (visited.has(cursor)) throw new Error('Repeated Changes page token');
      visited.add(cursor);
      const page = await this.request('changes', () => this.drive.changes(cursor));
      const next = page.nextPageToken ?? page.newStartPageToken;
      if (!next) throw new Error('Changes response omitted its checkpoint');
      if (page.nextPageToken === cursor) throw new Error('Repeated Changes page token');
      const effects: { change: Change; path?: string }[] = [];
      for (const change of page.changes) {
        if (change.file && change.file.id !== change.id) throw new Error('Changes identity mismatch');
        let path: string | undefined;
        const parent = change.file?.parentId;
        if (parent === this.binding.rootId) path = change.file!.name.normalize('NFC');
        else if (parent) {
          const ancestor = this.store.get<Observation>(`remote:${parent}`);
          if (ancestor && !ancestor.unavailable && ancestor.file.kind === 'folder') path = `${ancestor.path}/${change.file!.name.normalize('NFC')}`;
        }
        effects.push({ change, path });
      }
      if (effects.length || next !== cursor) await this.store.transact(tx => {
        for (const { change, path } of effects) {
          const previous = tx.get<Observation>(`remote:${change.id}`);
          // Every changed identity invalidates old partial pages that saw it,
          // even before it has a completed remote observation. A move/removal
          // can shift the source page boundary just like a content/name change.
          const listedParents = this.store.keys(`listedBy:${change.id}:`).map(key => key.slice(`listedBy:${change.id}:`.length));
          if (previous?.file.parentId) listedParents.push(previous.file.parentId);
          for (const parentId of new Set(listedParents)) {
            const partial = tx.get<FolderReceipt>(`folder:${parentId}`);
            if (partial?.nextPageToken !== undefined) this.schedule(tx, parentId, partial.path, true);
          }
          if (change.removed || !change.file || change.file.trashed || path === undefined) {
            if (previous) {
              tx.put(`remote:${change.id}`, { ...previous, unavailable: true });
              tx.put(`conflict:${previous.path}`, { path: previous.path, reason: membershipUncertain } satisfies Conflict);
              tx.delete(`dirty:${change.id}`);
            }
            continue;
          }
          if (!included(path, this.options.configDir)) continue;
          const structural = !previous || previous.path !== path || previous.unavailable;
          this.record(tx, change.file, path);
          const partial = change.file.parentId ? tx.get<FolderReceipt>(`folder:${change.file.parentId}`)?.nextPageToken : undefined;
          if ((structural || partial !== undefined) && change.file.parentId) {
            const parentPath = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
            this.schedule(tx, change.file.parentId, parentPath);
            if (change.file.kind === 'folder') this.schedule(tx, change.id, path);
          }
        }
        tx.put('cursor', next);
      });
      cursor = next;
      if (!page.nextPageToken) break;
    }
  }
  private async discover(): Promise<boolean> {
    const attempted = new Set<string>();
    for (;;) {
      const pending = this.store.entries<FolderReceipt>('folder:').map(([, value]) => value)
        .filter(folder => !attempted.has(folder.id) && folder.retryAt <= this.options.now());
      if (!pending.length) break;
      for (let offset = 0; offset < pending.length; offset += this.options.concurrency) {
        const batch = pending.slice(offset, offset + this.options.concurrency);
        await this.drain(batch.map(async folder => {
          attempted.add(folder.id);
          try { await this.listFolder(folder.id); }
          catch (error) {
            this.check();
            // A poisoned store will reject this commit and stop the whole run.
            await this.store.transact(tx => {
              const receipt = tx.get<FolderReceipt>(`folder:${folder.id}`);
              if (!receipt) return;
              if (error instanceof InvalidListingToken && receipt.nextPageToken !== undefined) {
                this.schedule(tx, folder.id, receipt.path, true); return;
              }
              const attempts = receipt.attempts + 1;
              tx.put(`folder:${folder.id}`, { ...receipt, attempts, error: errorMessage(error), retryAt: this.options.now() + Math.min(300_000, 1000 * 2 ** Math.min(attempts - 1, 8)) });
            });
          }
          this.refreshStatus();
        }));
      }
    }
    return attempted.size > 0;
  }
  private async listFolder(id: string): Promise<void> {
    const seen = new Set<string | undefined>();
    for (;;) {
      const receipt = this.store.get<FolderReceipt>(`folder:${id}`);
      if (!receipt) return;
      if (seen.has(receipt.nextPageToken)) throw new Error('Repeated folder page token');
      seen.add(receipt.nextPageToken);
      await this.boundary(id, receipt.path);
      const page = await this.request(`list:${id}`, () => this.drive.list(id, receipt.nextPageToken));
      if (page.incomplete) throw new Error('Incomplete Drive listing');
      if (page.nextPageToken && seen.has(page.nextPageToken)) throw new Error('Repeated folder page token');
      if (page.files.some(file => file.parentId !== id)) throw new Error('Folder listing identity mismatch');
      const children = page.nextPageToken ? [] : [...new Map([...this.store.entries<RemoteFile>(`listing:${id}:`).map(([, file]) => file), ...page.files].map(file => [file.id, file])).values()];
      await this.store.transact(tx => {
        const current = tx.get<FolderReceipt>(`folder:${id}`);
        if (!current || current.nextPageToken !== receipt.nextPageToken) throw new Error('Discovery receipt changed');
        for (const child of page.files) {
          tx.put(`listing:${id}:${child.id}`, child); tx.put(`listedBy:${child.id}:${id}`, true);
        }
        const updated = { ...receipt, nextPageToken: page.nextPageToken, error: undefined };
        if (page.nextPageToken) tx.put(`folder:${id}`, updated);
        else {
          const names = new Map<string, number>();
          for (const child of children) names.set(pathKey(child.name), (names.get(pathKey(child.name)) ?? 0) + 1);
          const blockedNames = new Set(children.filter(file => !safeName(file.name) || names.get(pathKey(file.name))! > 1).map(file => pathKey(file.name)));
          for (const name of blockedNames) tx.put(`blocked:${id}:${name}`, true);
          for (const child of children) {
            const path = receipt.path ? `${receipt.path}/${child.name.normalize('NFC')}` : child.name.normalize('NFC');
            if (blockedNames.has(pathKey(child.name))) {
              if (tx.get<Conflict>(`conflict:${path}`)?.category !== 'content') tx.put(`conflict:${path}`, { path, category: 'namespace', reason: 'Ambiguous or invalid Drive name' } satisfies Conflict);
              continue;
            }
            if (!included(path, this.options.configDir)) continue;
            const issue = tx.get<Conflict>(`conflict:${path}`);
            if (issue?.category === 'namespace' || issue?.reason === 'Ambiguous or invalid Drive name') tx.delete(`conflict:${path}`);
            this.record(tx, child, path);
            if (child.kind === 'folder' && !tx.get(`receipt:${child.id}`) && !tx.get(`folder:${child.id}`)) tx.put(`folder:${child.id}`, freshFolder(child.id, path));
          }
          const present = new Set(children.map(file => file.id));
          for (const key of this.store.keys(`member:${id}:`)) {
            const childId = key.slice(`member:${id}:`.length);
            if (present.has(childId)) continue;
            const previous = tx.get<Observation>(`remote:${childId}`);
            if (previous?.file.parentId === id) {
              tx.put(`remote:${childId}`, { ...previous, unavailable: true });
              tx.put(`conflict:${previous.path}`, { path: previous.path, reason: membershipUncertain } satisfies Conflict);
              tx.delete(`dirty:${childId}`);
            }
          }
          tx.delete(`folder:${id}`);
          tx.put(`receipt:${id}`, { ...updated, complete: true });
        }
      });
      if (!page.nextPageToken) return;
    }
  }
  private eligible(path: string): boolean { return !this.options.notesOnly || /\.(md|canvas|base)$/i.test(path); }
  private namespaceBlocked(path: string): boolean {
    const parts = path.split('/');
    for (let depth = 1; depth <= parts.length; depth++) {
      const current = parts.slice(0, depth).join('/');
      if (this.store.get(`conflict:${current}`) || (this.store.get<string[]>(`path:${pathKey(current)}`)?.length ?? 0) > 1
        || (this.store.get<string[]>(`localPaths:${pathKey(current)}`)?.length ?? 0) > 1) return true;
    }
    return false;
  }
  private async plan(): Promise<void> {
    const ids = new Set(this.store.keys('dirty:').map(key => key.slice(6)));
    for (const [, intent] of this.store.entries<LocalIntent>('local:')) {
      const matching = this.store.get<string[]>(`path:${pathKey(intent.path)}`) ?? [];
      if (intent.driveId) ids.add(intent.driveId);
      else {
        for (const id of matching) ids.add(id);
        if (!matching.length) await this.planCreate(intent);
      }
    }
    const clean: { id: string; path: string; fingerprint?: string; remoteContentId?: string; generation?: number }[] = [];
    const flush = async () => {
      if (!clean.length) return;
      const actions = clean.splice(0);
      const released: ContentReference[] = [];
      await this.store.transact(tx => {
        for (const action of actions) {
          if (action.fingerprint && action.remoteContentId) {
            tx.put(`base:${action.id}`, { path: action.path, localFingerprint: action.fingerprint, remoteContentId: action.remoteContentId } satisfies Baseline);
            tx.put(`baselinePath:${pathKey(action.path)}`, action.id);
          }
          const latest = tx.get<LocalIntent>(`local:${action.path}`);
          if (action.generation !== undefined && latest?.generation === action.generation) { released.push(latest.content); tx.delete(`local:${action.path}`); }
          tx.delete(`dirty:${action.id}`);
        }
      });
      await this.releaseUnused(released);
    };
    for (const id of ids) {
      this.check();
      if (this.store.get<Work>(`work:${id}`)) continue;
      const observation = this.store.get<Observation>(`remote:${id}`);
      if (!observation || observation.unavailable || observation.file.kind !== 'file') {
        await this.store.transact(tx => tx.delete(`dirty:${id}`)); continue;
      }
      const { file, path } = observation;
      const siblings = this.store.get<string[]>(`path:${pathKey(path)}`) ?? [];
      if (siblings.length !== 1 || this.namespaceBlocked(path)) continue;
      const parent = this.store.get<FolderReceipt>(`receipt:${file.parentId}`);
      if (!parent || this.store.get(`blocked:${file.parentId}:${pathKey(file.name)}`)) continue;
      const baseline = this.store.get<Baseline>(`base:${id}`);
      if (baseline && baseline.path !== path) {
        await this.store.transact(tx => tx.put(`conflict:${path}`, { path, reason: 'Location changed; explicit move reconciliation required' } satisfies Conflict));
        continue;
      }
      const intent = this.store.get<LocalIntent>(`local:${path}`);
      const localFingerprint = intent?.fingerprint ?? (await this.vault.stat(path) ? baseline?.localFingerprint : undefined);
      const decision = reconcile({ baseline, localFingerprint, remoteContentId: file.contentId, remoteFingerprint: file.fingerprint, materialize: Boolean(baseline || intent || this.eligible(path)) });
      if (decision === 'none' || decision === 'adopt') {
        if (decision === 'adopt') {
          const actual = await this.currentFingerprint(path);
          if (!actual || actual !== localFingerprint) { await this.observeLocal(path); continue; }
        }
        clean.push({ id, path,
          ...(decision === 'adopt' ? { fingerprint: localFingerprint, remoteContentId: file.contentId } : {}),
          generation: intent && (decision === 'adopt' || baseline?.localFingerprint === intent.fingerprint) ? intent.generation : undefined });
        if (clean.length >= 128) await flush();
      } else {
        const kind = decision === 'upload' ? 'upload' : 'download';
        const work: Work = { id, kind, path, remote: file, expectedLocal: baseline?.localFingerprint ?? null, expectedRemote: file.contentId,
          generation: intent?.generation, state: 'pending', attempts: 0, retryAt: 0,
          ...(kind === 'upload' && intent ? { content: intent.content, fingerprint: intent.fingerprint } : {}) };
        await this.store.transact(tx => {
          const latest = tx.get<LocalIntent>(`local:${path}`);
          if (kind === 'upload' && (!intent || latest?.generation !== intent.generation || latest.content.id !== intent.content.id)) { this.needsPass = true; return; }
          tx.put(`work:${id}`, work); tx.put(`queued:${pathKey(path)}`, id);
        });
      }
    }
    await flush();
  }
  private async planCreate(intent: LocalIntent): Promise<void> {
    if (this.namespaceBlocked(intent.path)) return;
    const separator = intent.path.lastIndexOf('/');
    const parentPath = separator < 0 ? '' : intent.path.slice(0, separator);
    const name = intent.path.slice(separator + 1);
    const parentId = await this.ensureParent(parentPath);
    if (!parentId) return;
    const parent = this.store.get<FolderReceipt>(`receipt:${parentId}`);
    if (!parent || this.store.get(`blocked:${parent.id}:${pathKey(name)}`)) return;
    if (this.store.get(`queued:${pathKey(intent.path)}`) || this.store.get(`conflict:${intent.path}`)
      || (this.store.get<string[]>(`localPaths:${pathKey(intent.path)}`)?.length ?? 0) > 1) return;
    const id = await this.request('allocateId', () => this.drive.allocateId());
    this.check();
    await this.store.transact(tx => {
      const current = tx.get<LocalIntent>(`local:${intent.path}`);
      if (current?.generation !== intent.generation || current.content.id !== intent.content.id) { this.needsPass = true; return; }
      tx.put(`queued:${pathKey(intent.path)}`, id); tx.put(`work:${id}`, { id, kind: 'create', path: intent.path,
      remote: { id, parentId: parent.id, name, kind: 'file', contentId: '' }, expectedLocal: intent.fingerprint,
      expectedRemote: '', generation: intent.generation, content: intent.content, fingerprint: intent.fingerprint,
      state: 'pending', attempts: 0, retryAt: 0 } satisfies Work); });
  }
  private async ensureParent(path: string): Promise<string | undefined> {
    if (!path) return this.binding.rootId;
    if (this.namespaceBlocked(path)) return;
    const ids = this.store.get<string[]>(`path:${pathKey(path)}`) ?? [];
    if (ids.length) {
      const remote = ids.length === 1 ? this.store.get<Observation>(`remote:${ids[0]}`) : undefined;
      if (remote?.file.kind === 'folder' && !remote.unavailable && this.store.get(`receipt:${ids[0]}`)) return ids[0];
      return;
    }
    if (this.store.get(`queued:${pathKey(path)}`)) return;
    const separator = path.lastIndexOf('/');
    const ancestor = await this.ensureParent(separator < 0 ? '' : path.slice(0, separator));
    if (!ancestor || !this.store.get(`receipt:${ancestor}`)) return;
    const name = path.slice(separator + 1);
    if (this.store.get(`blocked:${ancestor}:${pathKey(name)}`)) return;
    const id = await this.request('allocateId', () => this.drive.allocateId());
    await this.store.transact(tx => {
      tx.put(`queued:${pathKey(path)}`, id);
      tx.put(`work:${id}`, { id, kind: 'create-folder', path, remote: { id, name, parentId: ancestor, kind: 'folder', contentId: '' },
        expectedLocal: null, expectedRemote: '', state: 'pending', attempts: 0, retryAt: 0 } satisfies Work);
    });
    return;
  }
  private async execute(): Promise<void> {
    const keys = this.store.keys('work:');
    for (let offset = 0; offset < keys.length; offset += this.options.concurrency) {
      this.check();
      await this.drain(keys.slice(offset, offset + this.options.concurrency).map(async key => {
        const work = this.store.get<Work>(key);
        if (!work || work.state === 'blocked' || work.retryAt > this.options.now()) return;
        try { await this.transfer(work); }
        catch (error) {
          this.check();
          await this.store.transact(tx => {
            const current = tx.get<Work>(key);
            if (current) tx.put(key, { ...current, attempts: current.attempts + 1, error: errorMessage(error), retryAt: this.options.now() + Math.min(300_000, 1000 * 2 ** Math.min(current.attempts, 8)) });
          });
        }
        this.refreshStatus();
      }));
    }
  }
  private async transfer(work: Work): Promise<void> {
    const key = `work:${work.id}`;
    if (work.id === this.binding.rootId || !included(work.path, this.options.configDir)) throw new Error('Unsafe queued target');
    if (this.namespaceBlocked(work.path)) throw new Error('Waiting for unambiguous destination and ancestor folders');
    const observation = this.store.get<Observation>(`remote:${work.id}`);
    const parent = this.store.get<FolderReceipt>(`receipt:${work.remote.parentId}`);
    const ids = this.store.get<string[]>(`path:${pathKey(work.path)}`) ?? [];
    const aliases = this.store.get<string[]>(`localPaths:${pathKey(work.path)}`) ?? [];
    const conflict = this.store.get<Conflict>(`conflict:${work.path}`);
    if (!parent || observation?.unavailable || conflict?.reason === membershipUncertain) throw new Error('Waiting for current namespace/membership verification');
    if (this.store.get(`blocked:${parent.id}:${pathKey(work.remote.name)}`) || aliases.length > 1
      || conflict || ids.some(id => id !== work.id) || (observation && observation.path !== work.path)) {
      await this.conflict(work, 'Queued destination is no longer unambiguous');
      return;
    }
    if (work.kind === 'download') {
      const current = await this.boundary(work.id, work.path);
      if (current.parentId !== work.remote.parentId || current.name !== work.remote.name) throw new Error('Download target moved');
      if (current.contentId !== work.expectedRemote) {
        this.needsPass = true;
        const actual = work.state === 'publishing' && work.content ? await this.currentFingerprint(work.path) : undefined;
        const installed = actual && actual === work.fingerprint;
        const replacement: Work = { ...work, remote: current, expectedRemote: current.contentId,
          expectedLocal: installed ? work.fingerprint! : work.expectedLocal,
          content: undefined, fingerprint: undefined, previous: undefined, state: 'pending', error: undefined, retryAt: 0 };
        await this.store.transact(tx => {
          if (work.content) tx.put(`history:staged:${work.id}:${work.expectedRemote}`, work.content);
          if (installed) {
            tx.put(`base:${work.id}`, { path: work.path, localFingerprint: work.fingerprint!, remoteContentId: work.expectedRemote } satisfies Baseline);
            const local = tx.get<LocalIntent>(`local:${work.path}`);
            if (local?.fingerprint === work.fingerprint) tx.delete(`local:${work.path}`);
            if (work.previous) tx.put(`history:${work.id}:${work.expectedRemote}`, work.previous);
            tx.put('completed', (tx.get<number>('completed') ?? 0) + 1);
          }
          this.record(tx, current, work.path); tx.put(key, replacement);
        }); return;
      }
      if (!work.content) {
        const content = await this.downloadContent(work.id, work.expectedRemote);
        const hash = content.fingerprint;
        if (work.remote.fingerprint && hash !== work.remote.fingerprint) throw new Error('Downloaded checksum mismatch');
        work = { ...work, content, fingerprint: hash, state: 'verified' };
        await this.store.transact(tx => tx.put(key, work));
      }
      const local = await this.captureContent(work.path);
      this.check();
      const hash = local?.fingerprint ?? null;
      if (hash === work.fingerprint) { await this.acknowledge(work, work.expectedRemote); await this.releaseUnused([local]); return; }
      if (hash !== work.expectedLocal) { await this.conflict(work, 'Device contents differ from accepted baseline'); await this.releaseUnused([local]); return; }
      const before = local;
      work = { ...work, previous: before, state: 'publishing' };
      await this.store.transact(tx => tx.put(key, work));
      this.check();
      this.writeEpochs.set(work.path, (this.writeEpochs.get(work.path) ?? 0) + 1);
      let installed: boolean;
      try { installed = await this.vault.install(work.path, hash, work.content!); }
      finally { this.writeEpochs.set(work.path, (this.writeEpochs.get(work.path) ?? 0) + 1); }
      this.check();
      if (!installed) {
        await this.conflict(work, 'Device changed during guarded replacement or host cannot replace safely'); return;
      }
      await this.acknowledge(work, work.expectedRemote);
      return;
    }
    // The retained-revision protocol preserves plugin writes; no atomic media
    // compare-and-swap is assumed at this seam.
    const parentPath = work.path.includes('/') ? work.path.slice(0, work.path.lastIndexOf('/')) : '';
    const currentParent = await this.boundary(work.remote.parentId!, parentPath);
    if (currentParent.kind !== 'folder') throw new Error('Upload parent unavailable');
    const existing = await this.request(`metadata:${work.id}`, () => this.drive.get(work.id));
    if (existing) {
      await this.boundary(work.id, work.path);
      if (existing.trashed || existing.kind !== work.remote.kind || existing.name !== work.remote.name || existing.parentId !== work.remote.parentId) throw new Error('Upload identity changed');
      if (work.kind === 'create-folder') { await this.acknowledge(work, ''); return; }
      if (existing.fingerprint === work.fingerprint) { await this.acknowledge(work, existing.contentId); return; }
      if (work.kind === 'create' || existing.contentId !== work.expectedRemote) {
        const content = await this.downloadContent(work.id, existing.contentId);
        if (content.fingerprint === work.fingerprint) { await this.acknowledge(work, existing.contentId); await this.releaseUnused([content]); return; }
        await this.conflict({ ...work, remote: existing }, 'Drive contents changed before upload', content); return;
      }
    } else if (work.kind !== 'create' && work.kind !== 'create-folder') throw new Error('Upload target unavailable');
    work = { ...work, state: 'running' };
    await this.store.transact(tx => tx.put(key, work));
    this.check();
    const remote = work.kind === 'create-folder'
      ? await this.request(`createFolder:${work.id}`, () => this.drive.createFolder(work.remote))
      : this.drive.uploadArtifact
      ? await this.request(`${work.kind}:${work.id}`, () => this.drive.uploadArtifact!(work.remote, work.content!, this.vault.artifacts, { create: work.kind === 'create', session: work.uploadSession, signal: this.active?.controller.signal,
        saveSession: async session => { this.check(); await this.store.transact(tx => { const current = tx.get<Work>(key); if (!current) throw new Error('Upload work disappeared'); tx.put(key, { ...current, uploadSession: session }); }); },
      }))
      : work.kind === 'create'
      ? await this.request(`create:${work.id}`, async () => this.drive.create(work.remote, await this.vault.artifacts.read(work.content!), true))
      : await this.request(`upload:${work.id}`, async () => this.drive.upload(work.id, await this.vault.artifacts.read(work.content!), true));
    if (remote.id !== work.id || remote.parentId !== work.remote.parentId || remote.name !== work.remote.name) throw new Error('Upload response identity mismatch');
    if (remote.fingerprint && remote.fingerprint !== work.fingerprint) throw new Error('Uploaded checksum mismatch');
    await this.acknowledge({ ...work, remote }, remote.contentId);
  }
  private async conflict(work: Work, reason: string, remote: ContentReference | undefined = work.kind === 'download' ? work.content : undefined): Promise<void> {
    this.check();
    const capturedGeneration = this.store.get<number>(`generation:${work.path}`) ?? 0;
    const metadata = await this.vault.stat(work.path);
    const localContent = await this.captureContent(work.path);
    const localHash = localContent?.fingerprint;
    const released: (ContentReference | undefined)[] = [localContent];
    this.check();
    await this.store.transact(tx => {
      const latest = tx.get<LocalIntent>(`local:${work.path}`);
      if (latest) released.push(latest.content);
      const changedWhileReading = (tx.get<number>(`generation:${work.path}`) ?? 0) !== capturedGeneration;
      tx.put(`work:${work.id}`, { ...work, state: 'blocked' });
      tx.put(`conflict:${work.path}`, { path: work.path, reason, category: 'content', local: changedWhileReading ? latest?.content : localContent,
        remote, captured: work.kind === 'download' ? undefined : work.content } satisfies Conflict);
      if (localContent && metadata && localHash && !changedWhileReading && latest?.fingerprint !== localHash) {
        const generation = capturedGeneration + 1;
        tx.put(`generation:${work.path}`, generation);
        tx.put(`local:${work.path}`, { path: work.path, content: localContent, metadata, fingerprint: localHash, generation } satisfies LocalIntent);
      }
    });
    await this.releaseUnused(released);
  }
  private async acknowledge(work: Work, remoteContentId: string): Promise<void> {
    this.check();
    const released: (ContentReference | undefined)[] = [work.content, work.previous];
    await this.store.transact(tx => {
      if (work.kind === 'create-folder') {
        this.record(tx, work.remote, work.path);
        if (!tx.get(`receipt:${work.id}`) && !tx.get(`folder:${work.id}`)) this.schedule(tx, work.id, work.path);
        tx.delete(`work:${work.id}`); tx.delete(`queued:${pathKey(work.path)}`);
        tx.put('completed', (tx.get<number>('completed') ?? 0) + 1);
        this.needsPass = true;
        return;
      }
      tx.put(`base:${work.id}`, { path: work.path, localFingerprint: work.fingerprint!, remoteContentId } satisfies Baseline);
      tx.put(`baselinePath:${pathKey(work.path)}`, work.id);
      this.record(tx, { ...work.remote, contentId: remoteContentId, fingerprint: work.fingerprint }, work.path);
      tx.delete(`dirty:${work.id}`);
      tx.delete(`work:${work.id}`);
      tx.delete(`queued:${pathKey(work.path)}`);
      if (work.previous) tx.put(`history:${work.id}:${remoteContentId}`, work.previous);
      const local = tx.get<LocalIntent>(`local:${work.path}`);
      if (local) released.push(local.content);
      if (local && (local.generation === work.generation || local.fingerprint === work.fingerprint)) tx.delete(`local:${work.path}`);
      else if (local) tx.put(`local:${work.path}`, { ...local, driveId: work.id });
      tx.put('completed', (tx.get<number>('completed') ?? 0) + 1);
    });
    await this.releaseUnused(released);
  }
}
