import { MemoryArtifacts } from '../testing/memory-artifacts';
import { describe, expect, it } from 'vitest';
import { PersistentMockDrive } from './persistent-mock';
import { MemoryPersistence } from '../testing/memory-persistence';
import { GoogleDriveApi, type Http, type HttpRequest, type HttpResponse } from './google-drive';
import type { RemoteFile } from '../model';

describe('persistent mock server', () => {
  it('preserves a successful create even when its response is lost, across reopening', async () => {
    const disk = new MemoryPersistence(); const artifacts = new MemoryArtifacts(); const server = await PersistentMockDrive.open(disk, artifacts);
    const id = await server.allocateId(); const file: RemoteFile = { id, parentId: 'root-folder', name: 'new.md', kind: 'file', contentId: '' };
    server.simulator.failNext('create', id, 'after'); await expect(server.create(file, new Uint8Array([1, 2]), true)).rejects.toThrow();
    const reopened = await PersistentMockDrive.open(disk, artifacts); expect((await reopened.get(id))?.name).toBe('new.md');
    expect(await reopened.download(id, (await reopened.get(id))!.contentId)).toEqual(new Uint8Array([1, 2]));
    expect(await reopened.allocateId()).not.toBe(id);
  });
  it('poisons undurable state after failed persistence until authoritative reopen', async () => {
    const disk = new MemoryPersistence(); const artifacts = new MemoryArtifacts(); const server = await PersistentMockDrive.open(disk, artifacts);
    disk.failNext = 'before'; await expect(server.addNote('lost.md', 'data')).rejects.toThrow();
    await expect(server.get('root-folder')).rejects.toThrow('Reopen');
    await expect(server.addFolder('other', 'other')).rejects.toThrow('Reopen');
    const reopened = await PersistentMockDrive.open(disk, artifacts); expect(reopened.simulator.files.size).toBe(1);
  });
});
function driveFixture() {
  const records = new Map<string, object>([
    ['chosen', { id: 'chosen', name: 'Test', mimeType: 'application/vnd.google-apps.folder', parents: ['account-root'] }],
    ['note', { id: 'note', name: 'note.md', mimeType: 'text/markdown', parents: ['chosen'], headRevisionId: 'r1' }],
    ['outside', { id: 'outside', name: 'private.md', mimeType: 'text/markdown', parents: ['account-root'], headRevisionId: 'r1' }],
    ['account-root', { id: 'account-root', name: 'My Drive', mimeType: 'application/vnd.google-apps.folder' }],
  ]);
  const requests: HttpRequest[] = []; let onMedia: (() => void) | undefined;
  let intercept: ((request: HttpRequest) => Promise<HttpResponse | undefined>) | undefined;
  const http: Http = async request => {
    requests.push(request); const url = new URL(request.url); const id = url.pathname.split('/').at(-1)!;
    const custom = await intercept?.(request); if (custom) return custom;
    if (url.searchParams.get('alt') === 'media') { onMedia?.(); return { status: 200, json: undefined, arrayBuffer: new Uint8Array([0, 255, 128]).buffer }; }
    if (id === 'about') return { status: 200, json: { user: { permissionId: 'account' } }, arrayBuffer: new ArrayBuffer(0) };
    if (id === 'root') return { status: 200, json: { id: 'account-root' }, arrayBuffer: new ArrayBuffer(0) };
    if (request.method === 'POST' || request.method === 'PATCH') return { status: 200, json: { ...(records.get('note') ?? {}), headRevisionId: 'r2' }, arrayBuffer: new ArrayBuffer(0) };
    return { status: records.has(id) ? 200 : 404, json: records.get(id), arrayBuffer: new ArrayBuffer(0) };
  };
  return { records, requests, api: new GoogleDriveApi(http, async () => 'synthetic-access', 'chosen'), onMedia: (callback: () => void) => { onMedia = callback; },
    intercept: (callback: (request: HttpRequest) => Promise<HttpResponse | undefined>) => { intercept = callback; } };
}
describe('fresh Google HTTP adapter with simulated responses', () => {
  it('downloads bounded verified ranges into an artifact instead of one file buffer', async () => {
    const f = driveFixture(); const artifacts = new MemoryArtifacts();
    const bytes = new Uint8Array(2 * 1024 * 1024 + 123); bytes[bytes.length - 1] = 255;
    const expected = await artifacts.put(bytes); await artifacts.remove(expected);
    f.records.set('note', { ...f.records.get('note'), size: String(bytes.length), sha256Checksum: expected.fingerprint.slice(7) });
    const sizes: number[] = [];
    f.intercept(async (request): Promise<HttpResponse | undefined> => {
      if (!request.url.includes('alt=media')) return;
      const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers!.Range)!;
      const start = Number(match[1]), end = Number(match[2]); const chunk = bytes.slice(start, end + 1); sizes.push(chunk.length);
      expect(request.maxResponseBytes).toBe(chunk.length);
      return { status: 206, json: undefined, arrayBuffer: chunk.buffer, headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } };
    });
    const content = await f.api.downloadTo('note', 'r1', artifacts);
    expect(content.fingerprint).toBe(expected.fingerprint); expect(content.size).toBe(bytes.length);
    expect(sizes).toEqual([1024 * 1024, 1024 * 1024, 123]);
  });
  it('persists a resumable upload session before sending chunks and probes it after failure', async () => {
    const f = driveFixture(); const artifacts = new MemoryArtifacts();
    const content = await artifacts.put(new Uint8Array(6 * 1024 * 1024 + 17));
    const file = (await f.api.get('note'))!;
    const session = 'https://www.googleapis.com/upload/drive/v3/files/note?upload_id=synthetic-session';
    let saved: string | undefined; let accepted = 0; let fail = true; let probes = 0; let starts = 0;
    const chunks: number[] = [];
    f.intercept(async (request): Promise<HttpResponse | undefined> => {
      const url = new URL(request.url);
      if (url.searchParams.get('uploadType') === 'resumable') { starts++; expect(request.url).toContain('keepRevisionForever=true'); return { status: 200, json: {}, arrayBuffer: new ArrayBuffer(0), headers: { Location: session } }; }
      if (request.url !== session) return;
      expect(saved).toBe(session);
      const body = request.body as ArrayBuffer;
      if (!body.byteLength) { probes++; expect(request.headers!['Content-Range']).toBe(`bytes */${content.size}`); return { status: 308, json: {}, arrayBuffer: new ArrayBuffer(0), headers: { Range: `bytes=0-${accepted - 1}` } }; }
      chunks.push(body.byteLength); expect(body.byteLength).toBeLessThanOrEqual(1024 * 1024);
      expect(request.headers!['Content-Range']).toBe(`bytes ${accepted}-${accepted + body.byteLength - 1}/${content.size}`);
      if (accepted > 0 && fail) { fail = false; return { status: 503, json: {}, arrayBuffer: new ArrayBuffer(0) }; }
      accepted += body.byteLength;
      return accepted === content.size
        ? { status: 200, json: { ...f.records.get('note'), headRevisionId: 'r2', sha256Checksum: content.fingerprint.slice(7) }, arrayBuffer: new ArrayBuffer(0) }
        : { status: 308, json: {}, arrayBuffer: new ArrayBuffer(0), headers: { Range: `bytes=0-${accepted - 1}` } };
    });
    const saveSession = async (value: string | undefined) => { saved = value; };
    await expect(f.api.uploadArtifact(file, content, artifacts, { create: false, saveSession })).rejects.toThrow('interrupted');
    expect(saved).toBe(session);
    const result = await f.api.uploadArtifact(file, content, artifacts, { create: false, session: saved, saveSession });
    expect(result.contentId).toBe('r2'); expect(accepted).toBe(content.size); expect(probes).toBe(1); expect(starts).toBe(1);
    expect(chunks.at(-1)).toBe(17);
  });
  it('verifies account identity and selected root, rejecting account-root use', async () => {
    const f = driveFixture(); expect(await f.api.account()).toBe('account');
    expect(() => new GoogleDriveApi(async () => { throw new Error(); }, async () => '', 'root')).toThrow('folder');
  });
  it('refuses outside-root content access and root mutation', async () => {
    const f = driveFixture(); await expect(f.api.download('outside', 'r1')).rejects.toThrow();
    expect(f.requests.some(request => request.url.includes('alt=media'))).toBe(false);
    await expect(f.api.upload('chosen', new Uint8Array([1]), true)).rejects.toThrow('root');
  });
  it('rejects an observed rename during download even when the content revision stayed equal', async () => {
    const f = driveFixture(); f.onMedia(() => f.records.set('note', { ...f.records.get('note'), name: 'renamed.md' }));
    await expect(f.api.download('note', 'r1')).rejects.toThrow('changed');
  });
  it('preserves raw binary upload bytes and requests revision retention in the upload', async () => {
    const f = driveFixture(); await f.api.upload('note', new Uint8Array([0, 255, 128]), true);
    const upload = f.requests.find(request => request.url.includes('/upload/'))!;
    expect(upload.url).toContain('keepRevisionForever=true');
    const bytes = new Uint8Array(upload.body as ArrayBuffer); let found = false;
    for (let index = 0; index < bytes.length - 2; index++) if (bytes[index] === 0 && bytes[index + 1] === 255 && bytes[index + 2] === 128) found = true;
    expect(found).toBe(true); expect(upload.headers?.Authorization).toBe('Bearer synthetic-access'); expect(upload.url).not.toContain('synthetic-access');
  });
});
