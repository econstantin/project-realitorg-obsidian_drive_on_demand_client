import { setTimeout as scheduleTimeout, clearTimeout as cancelTimeout } from 'node:timers';
import * as fs from 'node:fs/promises';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import type { Readable } from 'node:stream';

export const MAX_JOURNAL_BYTES = 1024 * 1024 * 1024;

export class PipeReader {
  private iterator: AsyncIterator<Buffer>;
  private rest = Buffer.alloc(0);
  constructor(stream: Readable) { this.iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>; }
  async bytes(length: number): Promise<Buffer> {
    const result = Buffer.alloc(length);
    for (let offset = 0; offset < length;) {
      if (!this.rest.length) { const next = await this.iterator.next(); if (next.done) throw new Error('Desktop storage helper stopped'); this.rest = Buffer.from(next.value); }
      const amount = Math.min(length - offset, this.rest.length);
      this.rest.copy(result, offset, 0, amount); this.rest = this.rest.subarray(amount); offset += amount;
    }
    return result;
  }
  async line(): Promise<string> {
    const result: number[] = [];
    while (result.length < 128) { const value = (await this.bytes(1))[0]; if (value === 10) return Buffer.from(result).toString(); result.push(value); }
    throw new Error('Invalid desktop helper response');
  }
}
export class JournalSession {
  private reader: PipeReader;
  private exited: Promise<unknown>;
  private constructor(private child: ChildProcessWithoutNullStreams) {
    this.reader = new PipeReader(child.stdout); this.exited = once(child, 'close').catch(() => undefined);
  }
  static async open(host: NativeHost, relative: string): Promise<{ session: JournalSession; size: number }> {
    const session = new JournalSession(host.spawn('journal', relative));
    try {
      const header = await session.reader.line();
      if (header === 'BUSY') throw new Error('Storage is already open in another plugin instance');
      const match = /^READY (\d+)$/.exec(header);
      if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error('Invalid journal size');
      return { session, size: Number(match[1]) };
    } catch (error) { await session.abort(); throw error; }
  }
  read(length: number): Promise<Buffer> { return this.reader.bytes(length); }
  async abort(): Promise<void> { this.child.kill(); await this.exited; }
  private send(data: Buffer | string): Promise<void> {
    return new Promise((resolve, reject) => { this.child.stdin.write(data, error => { if (error) reject(error); else resolve(); }); });
  }
  async command(kind: 'A' | 'T', size: number, payload?: Buffer): Promise<void> {
    await this.send(`${kind} ${size}\n`); if (payload) await this.send(payload);
    if (await this.reader.line() !== 'OK') throw new Error('Desktop journal commit failed');
  }
  async replace(size: number, frames: Iterable<Buffer>, backup: boolean): Promise<void> {
    await this.send(`${backup ? 'B' : 'C'} ${size}\n`);
    for (const frame of frames) await this.send(frame);
    if (await this.reader.line() !== 'OK') throw new Error('Desktop journal compaction failed');
  }
  async close(): Promise<void> {
    await this.send('Q\n');
    if (await this.reader.line() !== 'OK') throw new Error('Desktop journal shutdown failed');
    this.child.stdin.end(); await this.exited;
  }
}
export class NativeHost {
  private constructor(readonly base: string, private helper: string, private identity: { dev: string; ino: string }) {}
  static async open(base: string, helper: string): Promise<NativeHost> {
    const canonical = await fs.realpath(base); const identity = await fs.stat(canonical, { bigint: true });
    if (!identity.isDirectory()) throw new Error('Invalid vault root');
    await fs.access(helper, 1);
    return new NativeHost(canonical, helper, { dev: String(identity.dev), ino: String(identity.ino) });
  }
  spawn(mode: string, relative: string, extra: string[] = []): ChildProcessWithoutNullStreams {
    const child = spawn(this.helper, [mode, this.base, this.identity.dev, this.identity.ino, relative, ...extra], { stdio: ['pipe', 'pipe', 'pipe'] });
    // Errors are surfaced by the closed output stream/exit code; consume them so
    // an unavailable helper cannot crash the Obsidian process.
    child.on('error', () => undefined); child.stdin.on('error', () => undefined); child.stderr.resume(); return child;
  }
  async *readStream(relative: string, offset = 0): AsyncIterable<Uint8Array> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid read offset');
    const child = this.spawn('read', relative, [String(offset)]);
    const closed = once(child, 'close') as Promise<[number | null]>;
    child.stdin.end();
    try {
      for await (const chunk of child.stdout) yield chunk as Buffer;
      if ((await closed)[0] !== 0) throw new Error('Unsafe or unavailable vault read');
    } finally { child.kill(); await closed.catch(() => undefined); }
  }
  async publishStream(relative: string, staging: string, source: AsyncIterable<Uint8Array>): Promise<number> {
    const child = this.spawn('publish', relative, [staging]);
    const closed = once(child, 'close') as Promise<[number | null]>;
    child.stdout.resume();
    try {
      for await (const chunk of source) {
        if (chunk.byteLength > 1024 * 1024) throw new Error('Transfer chunk exceeds the buffer budget');
        await new Promise<void>((resolve, reject) => { child.stdin.write(chunk, error => error ? reject(error) : resolve()); });
      }
      child.stdin.end(); const [code] = await closed;
      if (code === null) throw new Error('Artifact publication interrupted');
      return code;
    } finally { child.kill(); await closed.catch(() => undefined); }
  }
  async execute(mode: 'read' | 'publish' | 'publish-artifact' | 'snapshot' | 'sqlite-version' | 'directory' | 'unlink', relative: string, bytes?: Uint8Array, extra: string[] = []): Promise<{ code: number; bytes: Uint8Array }> {
    const child = this.spawn(mode, relative, extra); const chunks: Buffer[] = []; let length = 0;
    const timeout = scheduleTimeout(() => child.kill(), 30_000);
    child.stdout.on('data', (chunk: Buffer) => { length += chunk.length; if (length > 128 * 1024 * 1024) child.kill(); else chunks.push(chunk); });
    child.stdin.on('error', () => undefined); child.stdin.end(bytes);
    try {
      const [code] = await once(child, 'close') as [number | null];
      if (code === null || length > 128 * 1024 * 1024) throw new Error('Desktop file operation did not complete within lab limits');
      return { code, bytes: new Uint8Array(Buffer.concat(chunks)) };
    } finally { cancelTimeout(timeout); }
  }
}
