import type { Binding } from './model';
import { sameBinding } from './model';
import { contentReference } from './artifacts';

export interface Write { key: string; value?: unknown; delete?: true }
export function assertMetadata(value: unknown): void {
  if (ArrayBuffer.isView(value) || /\[object (?:Shared)?ArrayBuffer\]/.test(Object.prototype.toString.call(value))) throw new Error('File bytes are not metadata; store an artifact reference');
  if (contentReference(value)) return;
  if (value && typeof value === 'object') for (const child of Object.values(value)) assertMetadata(child);
}
/** commit is atomic: all writes or none. A rejected/uncertain commit poisons the
 * open store; reopening must recover the authoritative durable state. */
export interface Persistence {
  load(): Promise<ReadonlyMap<string, unknown>>;
  commit(writes: readonly Write[]): Promise<void>;
}
export class Transaction {
  private writes = new Map<string, Write>();
  constructor(private records: ReadonlyMap<string, unknown>) {}
  get<T>(key: string): T | undefined {
    const write = this.writes.get(key);
    return structuredClone(write ? write.delete ? undefined : write.value : this.records.get(key)) as T | undefined;
  }
  put(key: string, value: unknown): undefined { assertMetadata(value); this.writes.set(key, { key, value: structuredClone(value) }); }
  delete(key: string): undefined { this.writes.set(key, { key, delete: true }); }
  batch(): Write[] { return [...this.writes.values()]; }
}
export class SyncStore {
  private tail: Promise<void> = Promise.resolve();
  private poisoned = false;
  private indexes = new Map<string, Set<string>>();
  private references = new Map<string, Set<string>>();
  private constructor(private persistence: Persistence, private records: Map<string, unknown>) {
    for (const key of records.keys()) this.index(key, true);
  }
  private index(key: string, present: boolean): void {
    const prefixes = [key];
    for (let at = key.indexOf(':'); at >= 0; at = key.indexOf(':', at + 1)) prefixes.push(key.slice(0, at + 1));
    for (const prefix of prefixes) {
      let keys = this.indexes.get(prefix);
      if (!keys && !present) continue;
      if (!keys) { keys = new Set(); this.indexes.set(prefix, keys); }
      if (present) keys.add(key); else keys.delete(key);
      if (!keys.size) this.indexes.delete(prefix);
    }
    const visit = (value: unknown): void => {
      if (contentReference(value)) {
        let owners = this.references.get(value.id);
        if (!owners && present) { owners = new Set(); this.references.set(value.id, owners); }
        if (present) owners?.add(key); else owners?.delete(key);
        if (!owners?.size) this.references.delete(value.id);
      } else if (value && typeof value === 'object') for (const child of Object.values(value)) visit(child);
    };
    visit(this.records.get(key));
  }
  static async open(persistence: Persistence, binding: Binding): Promise<SyncStore> {
    const store = new SyncStore(persistence, new Map(await persistence.load()));
    const previous = store.get<Binding>('binding');
    const schema = store.get<number>('schema');
    const valid = (value: Binding | undefined): value is Binding => Boolean(value && typeof value === 'object'
      && [value.accountId, value.rootId, value.deviceId, value.vaultId].every(v => typeof v === 'string' && v.length > 0)
      && Number.isSafeInteger(value.epoch) && value.epoch >= 0);
    if (!valid(binding)) throw new Error('Invalid sync binding');
    if (store.records.size > 0) {
      if (!valid(previous) || schema !== 2) throw new Error('Incomplete or unsupported sync metadata; verified migration required');
      if (!sameBinding(previous, binding)) throw new Error('Foreign sync binding');
      for (const value of store.records.values()) assertMetadata(value);
    } else await store.transact(tx => { tx.put('binding', binding); tx.put('schema', 2); });
    return store;
  }
  private assertUsable(): void { if (this.poisoned) throw new Error('Persistence outcome uncertain; reopen sync store'); }
  get<T>(key: string): T | undefined { this.assertUsable(); return structuredClone(this.records.get(key)) as T | undefined; }
  keys(prefix: string): string[] {
    this.assertUsable();
    return [...(this.indexes.get(prefix) ?? [])];
  }
  count(prefix: string): number { this.assertUsable(); return this.indexes.get(prefix)?.size ?? 0; }
  referencesContent(id: string): boolean { this.assertUsable(); return Boolean(this.references.get(id)?.size); }
  contentIds(): ReadonlySet<string> { this.assertUsable(); return new Set(this.references.keys()); }
  entries<T>(prefix: string, limit = Infinity): [string, T][] {
    this.assertUsable(); const result: [string, T][] = [];
    for (const key of this.indexes.get(prefix) ?? []) { if (result.length >= limit) break; result.push([key, this.get<T>(key)!]); }
    return result;
  }
  transact(change: (tx: Transaction) => undefined): Promise<void> {
    const operation = this.tail.then(async () => {
      this.assertUsable();
      const tx = new Transaction(this.records);
      const result: unknown = change(tx);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch(() => undefined);
        throw new Error('Transaction reducer must be synchronous');
      }
      const writes = tx.batch();
      if (!writes.length) return;
      try { await this.persistence.commit(writes); }
      catch (error) { this.poisoned = true; throw error; }
      for (const write of writes) {
        this.index(write.key, false);
        if (write.delete) this.records.delete(write.key);
        else this.records.set(write.key, structuredClone(write.value));
        if (!write.delete) this.index(write.key, true);
      }
    });
    this.tail = operation.catch(() => undefined);
    return operation;
  }
}
