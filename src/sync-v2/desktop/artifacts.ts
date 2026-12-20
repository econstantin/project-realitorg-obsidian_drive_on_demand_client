import { createHash, randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ArtifactStore, ContentReference } from '../artifacts';
import { byteChunks, contentReference } from '../artifacts';
import { fingerprint } from '../model';
import type { NativeHost } from './native-host';

/** Durable, immutable artifact files. Private names are unrelated to vault paths.
 * Metadata owns references; releasing a finished task never loads every artifact. */
export class FileArtifacts implements ArtifactStore {
  private constructor(readonly host: NativeHost, private directory: string) {}
  static async open(host: NativeHost, directory: string): Promise<FileArtifacts> {
    if ((await host.execute('directory', directory)).code !== 0) throw new Error('Unsafe artifact directory');
    return new FileArtifacts(host, directory);
  }
  path(reference: ContentReference): string {
    if (!contentReference(reference)) throw new Error('Invalid content reference');
    return `${this.directory}/${reference.id}.bin`;
  }
  async snapshot(source: string): Promise<ContentReference> {
    const id = randomUUID().replace(/-/g, ''); const path = `${this.directory}/${id}.bin`;
    const result = await this.host.execute('snapshot', path, undefined, [source]);
    if (result.code !== 0) throw new Error('Unable to capture an immutable local generation');
    const match = /^SIZE (\d+)\n$/.exec(new TextDecoder().decode(result.bytes));
    if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error('Invalid local snapshot size');
    const hash = createHash('sha256'); let size = 0;
    try {
      for await (const chunk of this.host.readStream(path)) { size += chunk.length; hash.update(chunk); }
      if (size !== Number(match[1])) throw new Error('Local snapshot changed');
      return { artifact: 1, id, size, fingerprint: `sha256:${hash.digest('hex')}` };
    } catch (error) { await this.host.execute('unlink', path).catch(() => undefined); throw error; }
  }
  async put(input: Uint8Array | AsyncIterable<Uint8Array>): Promise<ContentReference> {
    const id = randomUUID().replace(/-/g, '');
    const hash = createHash('sha256'); let size = 0;
    const source = ArrayBuffer.isView(input) ? byteChunks(input) : input;
    async function* measured(): AsyncIterable<Uint8Array> { for await (const chunk of source) { size += chunk.length; hash.update(chunk); yield chunk; } }
    const staging = `${this.directory}/${id}.part`;
    try {
      if (await this.host.publishStream(`${this.directory}/${id}.bin`, staging, measured()) !== 0) throw new Error('Artifact publication failed');
      return { artifact: 1, id, size, fingerprint: `sha256:${hash.digest('hex')}` };
    } catch (error) { await this.host.execute('unlink', staging).catch(() => undefined); throw error; }
  }
  async *open(reference: ContentReference, offset = 0): AsyncIterable<Uint8Array> {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > reference.size) throw new Error('Invalid artifact offset');
    let size = offset;
    for await (const chunk of this.host.readStream(this.path(reference), offset)) { size += chunk.length; if (size > reference.size) throw new Error('Corrupt recovery artifact'); yield chunk; }
    if (size !== reference.size) throw new Error('Incomplete recovery artifact');
  }
  async verify(reference: ContentReference): Promise<void> {
    const hash = createHash('sha256'); for await (const chunk of this.open(reference)) hash.update(chunk);
    if (`sha256:${hash.digest('hex')}` !== reference.fingerprint) throw new Error('Corrupt recovery artifact');
  }
  async read(reference: ContentReference): Promise<Uint8Array> {
    const result = await this.host.execute('read', this.path(reference));
    if (result.code !== 0 || result.bytes.length !== reference.size || await fingerprint(result.bytes) !== reference.fingerprint) throw new Error('Missing or corrupt recovery artifact');
    return result.bytes;
  }
  async remove(reference: ContentReference): Promise<void> {
    const result = await this.host.execute('unlink', this.path(reference));
    if (result.code !== 0 && result.code !== 3) throw new Error('Artifact cleanup failed');
  }
  /** Startup only, after binding validation and while holding this binding's
   * metadata lease. Each binding/server owns a separate artifact directory. */
  async collectUnreferenced(referenced: ReadonlySet<string>): Promise<void> {
    for (const name of await readdir(join(this.host.base, ...this.directory.split('/')))) {
      const match = /^([0-9a-f]{32})\.(bin|part)$/.exec(name);
      if (!match || (match[2] === 'bin' && referenced.has(match[1]))) continue;
      const result = await this.host.execute('unlink', `${this.directory}/${name}`);
      if (result.code !== 0 && result.code !== 3) throw new Error('Interrupted artifact cleanup failed; saved content was preserved');
    }
  }
}
