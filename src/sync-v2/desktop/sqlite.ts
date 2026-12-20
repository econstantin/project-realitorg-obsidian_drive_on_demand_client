import { relative, sep } from 'node:path';
import { realpath } from 'node:fs/promises';
import { once } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PipeReader, type NativeHost } from './native-host';
import type { Persistence, Write } from '../store';
import { assertMetadata } from '../store';

/** SQLite owns transactions, recovery and WAL maintenance. The descriptor-relative
 * helper holds one OS lease for this store; no shell or arbitrary SQL is exposed. */
export class SqliteMetadata implements Persistence {
  private reader: PipeReader;
  private exited: Promise<unknown>;
  private tail: Promise<unknown> = Promise.resolve();
  private broken = false;
  private closed = false;
  private constructor(private child: ChildProcessWithoutNullStreams) {
    this.reader = new PipeReader(child.stdout); this.exited = once(child, 'close').catch(() => undefined);
  }
  static async open(directory: string, host: NativeHost, maximumPages?: number): Promise<SqliteMetadata> {
    if (maximumPages !== undefined && (!Number.isSafeInteger(maximumPages) || maximumPages < 1)) throw new Error('Invalid metadata capacity');
    const path = relative(host.base, await realpath(directory));
    if (path === '..' || path.startsWith(`..${sep}`) || path.startsWith(sep)) throw new Error('Metadata escaped its private root');
    const store = new SqliteMetadata(host.spawn('metadata', path.split(sep).join('/'), maximumPages === undefined ? [] : [String(maximumPages)]));
    try {
      const response = await store.reader.line();
      if (response === 'BUSY') throw new Error('Storage is already open in another plugin instance');
      if (response === 'LEGACY') throw new Error('Saved lab state requires verified migration; the original journal and pending work were preserved');
      if (response !== 'READY') throw new Error('Metadata storage did not open');
      return store;
    } catch (error) { store.child.kill(); await store.exited; throw error; }
  }
  private send(data: string | Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => { this.child.stdin.write(data, error => error ? reject(error) : resolve()); });
  }
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      if (this.closed || this.broken) throw new Error('Reopen metadata storage before use');
      try { return await run(); } catch (error) { this.broken = true; this.child.kill(); throw error; }
    });
    this.tail = result.catch(() => undefined); return result;
  }
  load(): Promise<ReadonlyMap<string, unknown>> {
    return this.enqueue(async () => {
      await this.send('L\n'); const records = new Map<string, unknown>();
      for (;;) {
        const header = await this.reader.line(); if (header === 'END') return records;
        const match = /^ROW (\d+) (\d+)$/.exec(header);
        if (!match || Number(match[1]) > 16384 || Number(match[2]) > 1024 * 1024) throw new Error('Invalid metadata row');
        const key = (await this.reader.bytes(Number(match[1]))).toString('utf8');
        const value: unknown = JSON.parse((await this.reader.bytes(Number(match[2]))).toString('utf8'));
        assertMetadata(value); records.set(key, value);
      }
    });
  }
  commit(writes: readonly Write[]): Promise<void> {
    // Validate/copy the whole batch before starting a durable transaction.
    let batch: { key: Buffer; value?: Buffer; remove: boolean }[];
    try {
      batch = writes.map(write => {
        assertMetadata(write.value); const key = Buffer.from(write.key);
        const json = write.delete ? undefined : JSON.stringify(write.value);
        const value = json === undefined ? undefined : Buffer.from(json);
        if (!key.length || key.length > 16384 || (!write.delete && !value) || (value && value.length > 1024 * 1024)) throw new Error('Invalid metadata record');
        return { key, value, remove: Boolean(write.delete) };
      });
    } catch (error) { return Promise.reject(error instanceof Error ? error : new Error('Invalid metadata batch')); }
    return this.enqueue(async () => {
      await this.send(`B ${batch.length}\n`);
      for (const row of batch) {
        await this.send(row.remove ? `D ${row.key.length}\n` : `P ${row.key.length} ${row.value!.length}\n`);
        await this.send(row.key); if (row.value) await this.send(row.value);
        if (await this.reader.line() !== 'STAGED') throw new Error('Metadata transaction interrupted');
      }
      if (await this.reader.line() !== 'OK') throw new Error('Metadata transaction not acknowledged');
    });
  }
  async close(): Promise<void> {
    await this.tail; if (this.closed) return; this.closed = true;
    if (this.broken) this.child.kill();
    else { await this.send('Q\n'); if (await this.reader.line() !== 'OK') throw new Error('Metadata close failed'); this.child.stdin.end(); }
    await this.exited;
  }
}
