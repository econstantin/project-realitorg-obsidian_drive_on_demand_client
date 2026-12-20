/** Bytes travel through this interface, never through metadata transactions. */
export interface ContentReference { artifact: 1; id: string; size: number; fingerprint: string }
export interface ArtifactStore {
  put(bytes: Uint8Array | AsyncIterable<Uint8Array>): Promise<ContentReference>;
  open(reference: ContentReference, offset?: number): AsyncIterable<Uint8Array>;
  read(reference: ContentReference): Promise<Uint8Array>;
  verify(reference: ContentReference): Promise<void>;
  remove(reference: ContentReference): Promise<void>;
}
export async function* byteChunks(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  for (let at = 0; at < bytes.length; at += 65536) yield bytes.subarray(at, at + 65536);
}
export function contentReference(value: unknown): value is ContentReference {
  if (!value || typeof value !== 'object') return false;
  if (!('artifact' in value)) return false;
  const ref = value as ContentReference;
  if (Object.keys(value).length !== 4 || ref.artifact !== 1 || typeof ref.id !== 'string' || !/^[0-9a-f]{32}$/.test(ref.id)
    || !Number.isSafeInteger(ref.size) || ref.size < 0 || typeof ref.fingerprint !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(ref.fingerprint)) {
    throw new Error('Invalid or unsupported content reference; recovery files must be preserved');
  }
  return true;
}
export function referencedContentIds(values: Iterable<unknown>): Set<string> {
  const result = new Set<string>();
  const visit = (value: unknown): void => {
    if (contentReference(value)) result.add(value.id);
    else if (value && typeof value === 'object') for (const child of Object.values(value)) visit(child);
  };
  for (const value of values) visit(value);
  return result;
}
