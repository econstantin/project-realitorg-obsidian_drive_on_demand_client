import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { realpath } from 'node:fs/promises';
import { JournalSession, MAX_JOURNAL_BYTES, type NativeHost } from './native-host';
import type { Persistence, Write } from '../store';

function encode(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value, (_key, item: unknown) => ArrayBuffer.isView(item)
    ? { $v2bytes: Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString('base64') } : item));
}
function decode(bytes: Buffer): unknown {
  return JSON.parse(bytes.toString('utf8'), (_key, item: unknown) => {
    if (item && typeof item === 'object' && '$v2bytes' in item) {
      const value = item.$v2bytes;
      if (typeof value !== 'string') throw new Error('Invalid journal bytes');
      return new Uint8Array(Buffer.from(value, 'base64'));
    }
    return item;
  }) as unknown;
}
/** Legacy lab format, retained for recovery compatibility only. New sync uses SQLite.
 * Desktop journal held by one native descriptor/OS flock. Each fsynced frame
 * is one logical transaction; uncertain outcomes require authoritative reopen. */
export class FileJournal implements Persistence {
  private records = new Map<string, unknown>();
  private tail: Promise<void> = Promise.resolve();
  private broken = false;
  private closed = false;
  private size = 0;
  private constructor(private session: JournalSession, private maximumBytes: number) {}
  static async open(directory: string, host: NativeHost, maximumBytes = MAX_JOURNAL_BYTES): Promise<FileJournal> {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 136 || maximumBytes > MAX_JOURNAL_BYTES) throw new Error('Invalid journal storage limit');
    const path = relative(host.base, await realpath(directory));
    if (path === '..' || path.startsWith(`..${sep}`) || path.startsWith(sep)) throw new Error('Journal escaped vault root');
    const { session, size } = await JournalSession.open(host, path.split(sep).join('/'));
    const journal = new FileJournal(session, maximumBytes);
    try { await journal.recover(size); return journal; }
    catch (error) { await session.abort(); throw error; }
  }
  private async recover(size: number): Promise<void> {
    let offset = 0; let consumed = 0;
    while (size - consumed >= 136) {
      const header = await this.session.read(136); consumed += 136;
      const lengthText = header.subarray(0, 8).toString('ascii');
      if (!/^[0-9a-f]{8}$/.test(lengthText)) throw new Error('Corrupt journal header');
      const headerChecksum = header.subarray(8, 72).toString('ascii');
      const checksum = header.subarray(72, 136).toString('ascii');
      if (createHash('sha256').update(lengthText + checksum).digest('hex') !== headerChecksum) throw new Error('Corrupt journal header');
      const length = Number.parseInt(lengthText, 16);
      if (length > 256 * 1024 * 1024) throw new Error('Journal frame exceeds lab storage limit');
      if (size - consumed < length) break;
      const payload = await this.session.read(length); consumed += length;
      if (createHash('sha256').update(payload).digest('hex') !== checksum) throw new Error('Corrupt journal transaction');
      const writes = decode(payload);
      if (!Array.isArray(writes) || writes.some((write: unknown) => !write || typeof write !== 'object'
        || !('key' in write) || typeof write.key !== 'string')) throw new Error('Invalid journal transaction');
      this.apply(writes as Write[]); offset = consumed;
    }
    while (consumed < size) { const count = Math.min(65536, size - consumed); await this.session.read(count); consumed += count; }
    if (offset !== size) await this.session.command('T', offset);
    this.size = offset;
    if (this.size > this.maximumBytes) {
      const payload = encode([...this.records].map(([key, value]) => ({ key, value })));
      const length = payload.length.toString(16).padStart(8, '0');
      const checksum = createHash('sha256').update(payload).digest('hex');
      const frame = Buffer.concat([Buffer.from(length + createHash('sha256').update(length + checksum).digest('hex') + checksum), payload]);
      if (frame.length > this.maximumBytes) throw new Error('Legacy current state exceeds storage limit; verified artifact migration required');
      await this.session.replace(frame.length, [frame], true); this.size = frame.length;
    }
  }
  private apply(writes: readonly Write[]): void {
    for (const write of writes) {
      if (write.delete) this.records.delete(write.key);
      else this.records.set(write.key, structuredClone(write.value));
    }
  }
  load(): Promise<ReadonlyMap<string, unknown>> {
    if (this.closed || this.broken) return Promise.reject(new Error('Reopen journal before use'));
    return Promise.resolve(structuredClone(this.records));
  }
  commit(writes: readonly Write[]): Promise<void> {
    const copied = structuredClone(writes);
    const operation = this.tail.then(async () => {
      if (this.closed || this.broken) throw new Error('Reopen journal before use');
      const payload = encode(copied);
      if (payload.length > 256 * 1024 * 1024) throw new Error('Journal transaction exceeds 256 MiB lab limit');
      const length = payload.length.toString(16).padStart(8, '0');
      const checksum = createHash('sha256').update(payload).digest('hex');
      const header = Buffer.from(length + createHash('sha256').update(length + checksum).digest('hex') + checksum);
      const frame = Buffer.concat([header, payload]);
      // Never acknowledge data that the same lab backend would refuse on restart.
      // Check in the serialized commit queue, including framing and recovered size.
      if (this.size + frame.length > this.maximumBytes) throw new Error('V2 lab journal storage limit reached; saved work is preserved. Further sync requires a storage backend with qualified compaction.');
      try {
        await this.session.command('A', frame.length, frame);
        this.size += frame.length;
        this.apply(copied);
      } catch (error) { this.broken = true; throw error; }
    });
    this.tail = operation.catch(() => undefined);
    return operation;
  }
  async close(): Promise<void> {
    await this.tail;
    if (this.closed) return;
    this.closed = true;
    await this.session.close();
  }
}
