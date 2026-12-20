import { fingerprint, type LocalMetadata, type VaultApi } from '../model';
import { MemoryArtifacts } from './memory-artifacts';
import type { ContentReference } from '../artifacts';
export class MockVault implements VaultApi {
  readonly artifacts = new MemoryArtifacts();
  readonly files = new Map<string, { bytes: Uint8Array; mtime: number }>();
  readonly directories = new Set<string>();
  reads = 0;
  installs = 0;
  beforeInstall?: () => Promise<void>;
  afterInstall?: () => void;
  supportsGuardedReplace = true;
  set(path: string, text: string | Uint8Array, mtime = Date.now()): void {
    const parts = path.split('/');
    if (this.directories.has(path)) throw new Error('Local path is a directory');
    for (let depth = 1; depth < parts.length; depth++) {
      const ancestor = parts.slice(0, depth).join('/');
      if (this.files.has(ancestor)) throw new Error('Local parent is a file');
      this.directories.add(ancestor);
    }
    this.files.set(path, { bytes: typeof text === 'string' ? new TextEncoder().encode(text) : new Uint8Array(text), mtime });
  }
  text(path: string): string | undefined {
    const file = this.files.get(path);
    return file ? new TextDecoder().decode(file.bytes) : undefined;
  }
  list(): Promise<LocalMetadata[]> {
    return Promise.resolve([...this.files].map(([path, f]) => ({ path, size: f.bytes.length, mtime: f.mtime })));
  }
  stat(path: string): Promise<LocalMetadata | undefined> {
    const file = this.files.get(path);
    return Promise.resolve(file && { path, size: file.bytes.length, mtime: file.mtime });
  }
  read(path: string): Promise<Uint8Array | undefined> {
    this.reads++;
    return Promise.resolve(this.files.has(path) ? new Uint8Array(this.files.get(path)!.bytes) : undefined);
  }
  async install(path: string, expected: string | null, content: ContentReference | Uint8Array): Promise<boolean> {
    if (!this.supportsGuardedReplace) return false;
    const bytes = ArrayBuffer.isView(content) ? content : await this.artifacts.read(content);
    await this.beforeInstall?.();
    const parts = path.split('/');
    if (this.directories.has(path) || parts.slice(0, -1).some((_, index) => this.files.has(parts.slice(0, index + 1).join('/')))) return false;
    // The mock's single-threaded guarded primitive compares the bytes that will
    // actually be replaced. Production adapters must prove their own mechanism.
    const current = this.files.get(path);
    const actual = current ? await fingerprint(current.bytes) : null;
    // Snapshot again after the asynchronous digest so a racing mutation cannot
    // reuse the previous snapshot's result.
    if (current !== this.files.get(path) || actual !== expected) return false;
    this.set(path, bytes);
    this.installs++;
    this.afterInstall?.();
    return true;
  }
}
