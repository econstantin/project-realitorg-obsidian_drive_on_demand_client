import { describe, expect, it, vi } from 'vitest';
import { FolderScope } from './folder-scope';

const folder = (parents: string[] = []) => ({ parents, mimeType: 'application/vnd.google-apps.folder', trashed: false });
describe('FolderScope', () => {
  it('fails closed without a real selected folder', () => {
    for (const root of [null, '', 'root']) expect(() => new FolderScope(() => root).capture()).toThrow();
  });
  it('checks live ancestry and accepts new descendants without an allowlist', async () => {
    const scope = new FolderScope(() => 'selected');
    const load = vi.fn(async (id: string) => id === 'selected' ? folder() : folder(['selected']));
    await scope.authorize(scope.capture(), 'new-child', load);
    expect(load).toHaveBeenCalledWith('new-child');
    const outside = async (id: string) => id === 'selected' ? folder() : folder();
    await expect(scope.authorize(scope.capture(), 'new-child', outside)).rejects.toThrow('outside');
  });
  it('rejects cycles, excessive depth, nonfolders and root edits', async () => {
    const scope = new FolderScope(() => 'selected'); const guard = scope.capture();
    await expect(scope.authorize(guard, 'selected', async () => folder(), { edit: true })).rejects.toThrow();
    await expect(scope.authorize(guard, 'cycle', async id => folder(id === 'selected' ? [] : ['cycle']))).rejects.toThrow();
    await expect(scope.authorize(guard, 'f0', async id => folder(id === 'selected' ? [] : [`f${Number(id.slice(1)) + 1}`]))).rejects.toThrow();
    await expect(scope.authorize(guard, 'selected', async () => ({ mimeType: 'text/plain', parents: [] }))).rejects.toThrow();
  });
  it('invalidates guards when the selected root changes during metadata loading', async () => {
    let root = 'selected'; const scope = new FolderScope(() => root); const guard = scope.capture();
    await expect(scope.authorize(guard, 'file', async () => { root = 'other'; return folder(['selected']); })).rejects.toThrow('changed');
  });
  it('detects a switch away and back using the root identity', () => {
    let identity = {};
    const scope = new FolderScope(() => 'selected', () => identity);
    const guard = scope.capture(); identity = {};
    expect(() => guard.assertCurrent()).toThrow('changed');
  });
});
