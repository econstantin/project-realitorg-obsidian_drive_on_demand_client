import { fingerprint } from '../model';
import { byteChunks, contentReference, type ArtifactStore, type ContentReference } from '../artifacts';
/** Simulated artifact disk survives reconstruction, separately from metadata. */
export class MemoryArtifacts implements ArtifactStore {
  readonly files = new Map<string, Uint8Array>();
  reads = 0;
  async put(input: Uint8Array | AsyncIterable<Uint8Array>): Promise<ContentReference> {
    const chunks: Uint8Array[] = []; let size = 0;
    if (!(ArrayBuffer.isView(input))) for await (const chunk of input) { chunks.push(new Uint8Array(chunk)); size += chunk.length; }
    const bytes = ArrayBuffer.isView(input) ? input : new Uint8Array(size);
    if (!(ArrayBuffer.isView(input))) { let at = 0; for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; } }
    const hash = await fingerprint(bytes); const id = crypto.randomUUID().replace(/-/g, '');
    if (!this.files.has(id)) this.files.set(id, new Uint8Array(bytes));
    return { artifact: 1, id, size: bytes.length, fingerprint: hash };
  }
  async *open(reference: ContentReference, offset = 0): AsyncIterable<Uint8Array> { yield* byteChunks((await this.read(reference)).subarray(offset)); }
  async verify(reference: ContentReference): Promise<void> { await this.read(reference); }
  async read(reference: ContentReference): Promise<Uint8Array> {
    this.reads++;
    const bytes = this.files.get(reference.id);
    if (!contentReference(reference) || !bytes || bytes.length !== reference.size || await fingerprint(bytes) !== reference.fingerprint) throw new Error('Missing or corrupt recovery artifact');
    return new Uint8Array(bytes);
  }
  remove(reference: ContentReference): Promise<void> { this.files.delete(reference.id); return Promise.resolve(); }
}
