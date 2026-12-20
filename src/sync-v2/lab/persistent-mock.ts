import { errorMessage, type DriveApi, type RemoteFile } from '../model';
import type { Persistence, Write } from '../store';
import type { ArtifactStore, ContentReference } from '../artifacts';
import { MockGoogleDrive, type Revision } from '../testing/mock-drive';
interface Meta { serial: number; revision: number; historyLength: number; accountId: string; inaccessible: string[] }
/** Local simulated server persistence is independent from the device sync ledger.
 * A response-loss fault is raised only after the simulated mutation is durable. */
export class PersistentMockDrive implements DriveApi {
  readonly simulator = new MockGoogleDrive();
  offline = false;
  private tail: Promise<void> = Promise.resolve();
  private historyLength = 0;
  private broken = false;
  private constructor(private persistence: Persistence, private artifacts: ArtifactStore) {}
  static async open(persistence: Persistence, artifacts: ArtifactStore): Promise<PersistentMockDrive> {
    const instance = new PersistentMockDrive(persistence, artifacts); const rows = await persistence.load(); const meta = rows.get('meta') as Meta | undefined;
    if (meta) {
      const revisions = new Map<string, Revision[]>();
      for (const [key, value] of rows) if (key.startsWith('revision:')) {
        const row = value as { id: string; revision: Omit<Revision, 'bytes'> & { content: ContentReference } }; const current = revisions.get(row.id) ?? [];
        current.push({ contentId: row.revision.contentId, retained: row.revision.retained, bytes: await artifacts.read(row.revision.content) }); revisions.set(row.id, current);
      }
      for (const list of revisions.values()) list.sort((a, b) => Number(a.contentId.split('-').at(-1)) - Number(b.contentId.split('-').at(-1)));
      instance.simulator.restore({ ...meta, files: [...rows].filter(([key]) => key.startsWith('file:')).map(([, value]) => value as RemoteFile),
        revisions: [...revisions], history: Array.from({ length: meta.historyLength }, (_, index) => {
          const event = rows.get(`event:${index}`) as { id: string; removed: boolean } | undefined;
          if (!event) throw new Error('Incomplete mock server history'); return event;
        }) });
      instance.historyLength = meta.historyLength;
    } else await instance.persist(instance.simulator.rootId);
    return instance;
  }
  private async persist(id?: string): Promise<void> {
    const delta = this.simulator.persistentDelta(this.historyLength, id);
    const writes: Write[] = [{ key: 'meta', value: delta.meta }];
    if (delta.file) writes.push({ key: `file:${delta.file.id}`, value: delta.file });
    if (id && delta.revision) writes.push({ key: `revision:${id}:${delta.revision.contentId}`, value: { id, revision: { contentId: delta.revision.contentId,
      retained: delta.revision.retained, content: await this.artifacts.put(delta.revision.bytes) } } });
    delta.events.forEach((event, index) => writes.push({ key: `event:${this.historyLength + index}`, value: event }));
    try { await this.persistence.commit(writes); this.historyLength = delta.meta.historyLength; }
    catch (error) { this.broken = true; throw error; }
  }
  private mutation<T>(id: string | undefined, invoke: () => Promise<T> | T, resultId?: (result: T) => string): Promise<T> {
    const result = this.tail.then(async () => {
      if (this.broken) throw new Error('Reopen mock Drive after uncertain storage outcome');
      if (this.offline) throw new Error('Mock Drive is offline');
      let value: T | undefined; let failure: unknown;
      try { value = await invoke(); } catch (error) { failure = error; }
      await this.persist(value !== undefined && resultId ? resultId(value) : id);
      if (failure) throw failure instanceof Error ? failure : new Error(errorMessage(failure));
      return value as T;
    });
    this.tail = result.then(() => undefined, () => undefined); return result;
  }
  private async read<T>(invoke: () => Promise<T>): Promise<T> { await this.tail; if (this.broken) throw new Error('Reopen mock Drive after uncertain storage outcome'); if (this.offline) throw new Error('Mock Drive is offline'); return invoke(); }
  account() { return this.read(() => this.simulator.account()); }
  startToken() { return this.read(() => this.simulator.startToken()); }
  list(id: string, page?: string) { return this.read(() => this.simulator.list(id, page)); }
  changes(page: string) { return this.read(() => this.simulator.changes(page)); }
  get(id: string) { return this.read(() => this.simulator.get(id)); }
  download(id: string, content: string) { return this.read(() => this.simulator.download(id, content)); }
  allocateId() { return this.mutation(undefined, () => this.simulator.allocateId()); }
  create(file: RemoteFile, bytes: Uint8Array, retained: true) { return this.mutation(file.id, () => this.simulator.create(file, bytes, retained)); }
  createFolder(file: RemoteFile) { return this.mutation(file.id, () => this.simulator.createFolder(file)); }
  upload(id: string, bytes: Uint8Array, retained: true) { return this.mutation(id, () => this.simulator.upload(id, bytes, retained)); }
  addNote(name: string, text: string, parent = this.simulator.rootId) { return this.mutation(undefined, () => this.simulator.file(name, text, parent), id => id); }
  addFolder(name: string, id: string) { return this.mutation(id, () => this.simulator.folder(name, this.simulator.rootId, id)); }
  editNote(id: string, text: string) { return this.mutation(id, () => this.simulator.externalEdit(id, text)); }
}
