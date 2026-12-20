import type { Persistence, Write } from '../store';
/** State survives reconstruction of the store/engine, not host process death. */
export class MemoryPersistence implements Persistence {
  readonly records = new Map<string, unknown>();
  commits = 0;
  writes = 0;
  bytes = 0;
  failNext: 'before' | 'after' | undefined;
  async load(): Promise<ReadonlyMap<string, unknown>> { return structuredClone(this.records); }
  commit(writes: readonly Write[]): Promise<void> {
    const failure = this.failNext;
    this.failNext = undefined;
    if (failure === 'before') return Promise.reject(new Error('Storage write failed'));
    for (const write of writes) {
      if (write.delete) this.records.delete(write.key);
      else this.records.set(write.key, structuredClone(write.value));
    }
    this.commits++;
    this.writes += writes.length;
    this.bytes += JSON.stringify(writes).length;
    return failure === 'after' ? Promise.reject(new Error('Storage acknowledgement lost')) : Promise.resolve();
  }
}
