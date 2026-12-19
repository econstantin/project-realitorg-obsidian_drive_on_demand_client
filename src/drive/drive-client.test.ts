import { describe, it, expect, vi } from 'vitest';
import { DriveClient, isFolder, isGoogleNative } from './drive-client';
import { CancelToken } from '../util/cancel-token';
import type { HttpFn, HttpResponse } from '../http';

function res(status: number, body: unknown, arrayBuffer?: ArrayBuffer): HttpResponse {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { status, text, arrayBuffer, json: <T>() => JSON.parse(text) as T };
}
const token = async () => 'AT';

describe('helpers', () => {
  it('isFolder / isGoogleNative', () => {
    expect(isFolder('application/vnd.google-apps.folder')).toBe(true);
    expect(isGoogleNative('application/vnd.google-apps.document')).toBe(true);
    expect(isGoogleNative('application/vnd.google-apps.folder')).toBe(false);
    expect(isGoogleNative('text/markdown')).toBe(false);
  });
});

describe('DriveClient.children', () => {
  it('sends the Bearer, encodes the apostrophe as %27, and follows pagination', async () => {
    const pages: HttpResponse[] = [
      res(200, { nextPageToken: 'p2', files: [{ id: '1', name: 'a.md', mimeType: 'text/markdown', modifiedTime: 't1' }] }),
      res(200, { files: [{ id: '2', name: 'b.md', mimeType: 'text/markdown', modifiedTime: 't2' }] }),
    ];
    let call = 0;
    const http = vi.fn(async () => pages[call++]) as unknown as HttpFn;
    const c = new DriveClient(http, token);

    const items = await c.children('FID');
    expect(items.map((f) => f.id)).toEqual(['1', '2']);

    const firstUrl = vi.mocked(http).mock.calls[0][0].url;
    expect(firstUrl).toContain('%27FID%27%20in%20parents');
    expect(vi.mocked(http).mock.calls[0][0].headers?.Authorization).toBe('Bearer AT');
    // 2nd call has a pageToken
    expect(vi.mocked(http).mock.calls[1][0].url).toContain('pageToken=p2');
  });

  it('throws on non-200 status', async () => {
    const http = vi.fn(async () => res(403, 'nope')) as unknown as HttpFn;
    await expect(new DriveClient(http, token).children('X')).rejects.toThrow('403');
  });
});

describe('DriveClient.readText / readBinary', () => {
  it('readText fetches alt=media as text', async () => {
    const http = vi.fn(async () => res(200, 'contenu')) as unknown as HttpFn;
    expect(await new DriveClient(http, token).readText('FID')).toBe('contenu');
    expect(vi.mocked(http).mock.calls[0][0].url).toContain('/files/FID?alt=media');
  });

  it('readBinary retourne l arrayBuffer', async () => {
    const buf = new Uint8Array([1, 2, 3]).buffer;
    const http = vi.fn(async () => res(200, '', buf)) as unknown as HttpFn;
    expect(await new DriveClient(http, token).readBinary('FID')).toBe(buf);
  });
});

describe('DriveClient.listTree', () => {
  it('walks recursively and computes relative paths', async () => {
    const byFolder: Record<string, unknown> = {
      root: { files: [
        { id: 'd1', name: 'cycles', mimeType: 'application/vnd.google-apps.folder', modifiedTime: 't' },
        { id: 'f1', name: 'note.md', mimeType: 'text/markdown', modifiedTime: 't' },
      ] },
      d1: { files: [
        { id: 'f2', name: 'jan.md', mimeType: 'text/markdown', modifiedTime: 't' },
      ] },
    };
    const http = vi.fn(async (req: { url: string }) => {
      const m = /%27([^%]+)%27%20in%20parents/.exec(req.url);
      const folder = m ? m[1] : 'root';
      return res(200, byFolder[folder] ?? { files: [] });
    }) as unknown as HttpFn;

    const nodes = await new DriveClient(http, token).listTree();
    const paths = nodes.map((n) => n.path).sort();
    expect(paths).toEqual(['cycles', 'cycles/jan.md', 'note.md']);
    const cycles = nodes.find((n) => n.path === 'cycles')!;
    expect(cycles.isFolder).toBe(true);
    expect(nodes.find((n) => n.path === 'cycles/jan.md')!.isFolder).toBe(false);
  });
});

describe('DriveClient.subtree', () => {
  it('walks an arbitrary folder with paths relative to the parent', async () => {
    const byFolder: Record<string, unknown> = {
      D: { files: [
        { id: 's1', name: 'sub', mimeType: 'application/vnd.google-apps.folder', modifiedTime: 't' },
        { id: 'f1', name: 'a.md', mimeType: 'text/markdown', modifiedTime: 't' },
      ] },
      s1: { files: [{ id: 'f2', name: 'b.md', mimeType: 'text/markdown', modifiedTime: 't' }] },
    };
    const http = vi.fn(async (req: { url: string }) => {
      const m = /%27([^%]+)%27%20in%20parents/.exec(req.url);
      return res(200, byFolder[m ? m[1] : ''] ?? { files: [] });
    }) as unknown as HttpFn;
    const nodes = await new DriveClient(http, token).subtree('D', 'dir');
    expect(nodes.map((n) => n.path).sort()).toEqual(['dir/a.md', 'dir/sub', 'dir/sub/b.md']);
  });

  it('rejects with CancelledError if the token is already cancelled', async () => {
    const http = vi.fn(async () => res(200, { files: [] })) as unknown as HttpFn;
    const client = new DriveClient(http, token);
    const cancelToken = new CancelToken();
    cancelToken.cancel();
    await expect(client.subtree('root', '', cancelToken)).rejects.toThrow('Cancelled');
  });
});

describe('DriveClient.updateText', () => {
  it('PATCHes the content as a media upload', async () => {
    const http = vi.fn(async () => res(200, { id: 'x' })) as unknown as HttpFn;
    await new DriveClient(http, token).updateText('FID', 'nouveau');
    const call = vi.mocked(http).mock.calls[0][0];
    expect(call.method).toBe('PATCH');
    expect(call.url).toContain('/upload/drive/v3/files/FID');
    expect(call.url).toContain('uploadType=media');
    expect(call.body).toBe('nouveau');
    expect(call.headers?.Authorization).toBe('Bearer AT');
  });

  it('throw si status ≠ 200', async () => {
    const http = vi.fn(async () => res(403, 'no')) as unknown as HttpFn;
    await expect(new DriveClient(http, token).updateText('X', 'c')).rejects.toThrow('403');
  });
});

describe('DriveClient.getRevision', () => {
  it('GETs the revision metadata', async () => {
    const http = vi.fn(async () => res(200, { headRevisionId: 'rev9', modifiedTime: 't9' })) as unknown as HttpFn;
    const r = await new DriveClient(http, token).getRevision('FID');
    expect(r.headRevisionId).toBe('rev9');
    const call = vi.mocked(http).mock.calls[0][0];
    expect(call.url).toContain('/files/FID');
    expect(call.url).toContain('headRevisionId');
  });
});

describe('DriveClient.updateText returns the revision', () => {
  it('returns headRevisionId from the response', async () => {
    const http = vi.fn(async () => res(200, { headRevisionId: 'rNEW' })) as unknown as HttpFn;
    expect(await new DriveClient(http, token).updateText('FID', 'c')).toBe('rNEW');
  });
});

describe('DriveClient.createFile', () => {
  it('POSTs multipart with metadata + content, returns id+rev', async () => {
    const http = vi.fn(async () => res(200, { id: 'NEW', headRevisionId: 'r1' })) as unknown as HttpFn;
    const r = await new DriveClient(http, token).createFile('PARENT', 'note.md', 'contenu');
    expect(r).toEqual({ id: 'NEW', headRevisionId: 'r1' });
    const call = vi.mocked(http).mock.calls[0][0];
    expect(call.method).toBe('POST');
    expect(call.url).toContain('/upload/drive/v3/files');
    expect(call.url).toContain('uploadType=multipart');
    expect(call.body).toContain('note.md');
    expect(call.body).toContain('"parents":["PARENT"]');
    expect(call.body).toContain('contenu');
  });
});

describe('DriveClient.createBinaryFile', () => {
  it('builds a binary-safe multipart body (JSON metadata + raw bytes intact)', async () => {
    const http = vi.fn(async () => res(200, { id: 'NEWBIN', headRevisionId: 'r1' })) as unknown as HttpFn;
    const data = new Uint8Array([0, 1, 2, 255, 254, 253]).buffer;
    const r = await new DriveClient(http, token).createBinaryFile('PARENT', 'photo.png', data, 'image/png');
    expect(r).toEqual({ id: 'NEWBIN', headRevisionId: 'r1' });
    const call = vi.mocked(http).mock.calls[0][0];
    expect(call.method).toBe('POST');
    expect(call.url).toContain('uploadType=multipart');
    expect(call.headers?.['Content-Type']).toMatch(/^multipart\/related; boundary=/);
    expect(call.body).toBeInstanceOf(ArrayBuffer);
    const bytes = new Uint8Array(call.body as ArrayBuffer);
    // the raw binary bytes appear intact somewhere in the sent body
    const dataBytes = new Uint8Array(data);
    let found = -1;
    for (let i = 0; i <= bytes.length - dataBytes.length; i++) {
      if (dataBytes.every((b, j) => bytes[i + j] === b)) { found = i; break; }
    }
    expect(found).toBeGreaterThanOrEqual(0);
    // the metadata (name + parent) are present in plain text
    const asText = new TextDecoder().decode(bytes);
    expect(asText).toContain('"photo.png"');
    expect(asText).toContain('"PARENT"');
  });
});

describe('DriveClient.aboutUser', () => {
  it('fetches the email and name of the connected account', async () => {
    const http = vi.fn(async () => res(200, { user: { emailAddress: 'loic@example.com', displayName: 'Loïc' } })) as unknown as HttpFn;
    const r = await new DriveClient(http, token).aboutUser();
    expect(r).toEqual({ email: 'loic@example.com', name: 'Loïc' });
    const call = vi.mocked(http).mock.calls[0][0];
    expect(call.url).toContain('/about?fields=');
    expect(call.headers?.Authorization).toBe('Bearer AT');
  });

  it('throws on non-200 status', async () => {
    const http = vi.fn(async () => res(401, 'unauthorized')) as unknown as HttpFn;
    await expect(new DriveClient(http, token).aboutUser()).rejects.toThrow('401');
  });
});

describe('DriveClient.moveFile', () => {
  it('fetches the current parents then PATCHes addParents/removeParents + name', async () => {
    const calls: { url: string; method?: string; body?: string }[] = [];
    const http = vi.fn(async (req: { url: string; method?: string; body?: string }) => {
      calls.push(req);
      if (req.url.includes('fields=parents')) return res(200, { parents: ['OLD_PARENT'] });
      return res(200, { id: 'F' });
    }) as unknown as HttpFn;
    await new DriveClient(http, token).moveFile('F', { name: 'nouveau.md', addParentId: 'NEW_PARENT' });
    // 1st call: GET parents; 2nd: PATCH move
    expect(calls[0].url).toContain('/files/F?fields=parents');
    const patch = calls[1];
    expect(patch.method).toBe('PATCH');
    expect(patch.url).toContain('addParents=NEW_PARENT');
    expect(patch.url).toContain('removeParents=OLD_PARENT');
    expect(patch.body).toContain('"name":"nouveau.md"');
  });

  it('does not remove a parent equal to the new one (move within the same folder = plain rename)', async () => {
    const calls: { url: string }[] = [];
    const http = vi.fn(async (req: { url: string }) => {
      calls.push(req);
      if (req.url.includes('fields=parents')) return res(200, { parents: ['SAME'] });
      return res(200, { id: 'F' });
    }) as unknown as HttpFn;
    await new DriveClient(http, token).moveFile('F', { name: 'x.md', addParentId: 'SAME' });
    expect(calls[1].url).not.toContain('removeParents');
  });
});

describe('DriveClient.getStartPageToken / listChanges', () => {
  it('getStartPageToken returns the start token', async () => {
    const http = vi.fn(async () => res(200, { startPageToken: 'TOK1' })) as unknown as HttpFn;
    expect(await new DriveClient(http, token).getStartPageToken()).toBe('TOK1');
    const call = vi.mocked(http).mock.calls[0][0];
    expect(call.url).toContain('/changes/startPageToken');
  });

  it('listChanges reports fileId + removed (removed or trashed) + current name/parents', async () => {
    const http = vi.fn(async () => res(200, {
      changes: [
        { fileId: 'A', file: { name: 'Renamed.md', parents: ['P1'], trashed: false, headRevisionId: 'r2', md5Checksum: 'checksum' } },
        { fileId: 'B', removed: true },
        { fileId: 'C', file: { trashed: true } },
      ],
      newStartPageToken: 'TOK2',
    })) as unknown as HttpFn;
    const r = await new DriveClient(http, token).listChanges('TOK1');
    expect(r.changes).toEqual([
      { fileId: 'A', removed: false, name: 'Renamed.md', parents: ['P1'], mimeType: undefined, headRevisionId: 'r2', md5Checksum: 'checksum' },
      { fileId: 'B', removed: true, name: undefined, parents: undefined, mimeType: undefined, headRevisionId: undefined, md5Checksum: undefined },
      { fileId: 'C', removed: true, name: undefined, parents: undefined, mimeType: undefined, headRevisionId: undefined, md5Checksum: undefined },
    ]);
    expect(r.newStartPageToken).toBe('TOK2');
    const call = vi.mocked(http).mock.calls[0][0];
    expect(call.url).toContain('pageToken=TOK1');
    expect(call.url).toContain(encodeURIComponent('file(name,parents,trashed,mimeType,headRevisionId,md5Checksum)'));
  });

  it.each([
    [410, {}, true],
    [400, { error: { errors: [{ reason: 'invalid', location: 'pageToken' }] } }, true],
    [400, { error: { errors: [{ reason: 'invalid', location: 'fields' }] } }, false],
    [401, {}, false], [403, {}, false], [404, {}, false], [429, {}, false], [503, {}, false],
  ])('classifies Changes status %s using the request error details', async (status, body, invalidCursor) => {
    const http = vi.fn<HttpFn>(async () => res(status, body));
    await expect(new DriveClient(http, token).listChanges('CUR')).rejects.toMatchObject({ status, invalidCursor });
  });

  it('listChanges reports nextPageToken for pagination', async () => {
    const http = vi.fn(async () => res(200, { changes: [{ fileId: 'X' }], nextPageToken: 'P2' })) as unknown as HttpFn;
    const r = await new DriveClient(http, token).listChanges('P1');
    expect(r.nextPageToken).toBe('P2');
    expect(r.newStartPageToken).toBeUndefined();
  });
});

describe('DriveClient.createDriveFolder', () => {
  it('POSTs a folder and returns the id', async () => {
    const http = vi.fn(async () => res(200, { id: 'FID' })) as unknown as HttpFn;
    const r = await new DriveClient(http, token).createDriveFolder('PARENT', 'dossier');
    expect(r).toEqual({ id: 'FID' });
    const call = vi.mocked(http).mock.calls[0][0];
    expect(call.method).toBe('POST');
    expect(call.body).toContain('application/vnd.google-apps.folder');
    expect(call.body).toContain('"parents":["PARENT"]');
  });
});

describe('DriveClient.findByNames', () => {
  it('escapes quotes, batches 30 names per query, returns parents', async () => {
    const http = vi.fn(async () => res(200, { files: [{ id: '1', name: "l'été.md", mimeType: 'text/markdown', parents: ['P'] }] })) as unknown as HttpFn;
    const c = new DriveClient(http, token);
    const names = ["l'été.md", ...Array.from({ length: 30 }, (_, i) => `n${i}.md`)];
    const out = await c.findByNames(names);
    expect(vi.mocked(http).mock.calls).toHaveLength(2);
    const q = decodeURIComponent(vi.mocked(http).mock.calls[0][0].url);
    expect(q).toContain("name = 'l\\'été.md'");
    expect(q).toContain("mimeType != 'application/vnd.google-apps.folder'");
    expect(out[0].parents).toEqual(['P']);
  });
});

describe('working-folder enforcement', () => {
  const folderMime = 'application/vnd.google-apps.folder';
  function fixture() {
    let root: string | null = 'selected';
    const items: Record<string, { parents: string[]; mimeType: string; trashed?: boolean }> = {
      selected: { parents: ['drive-root'], mimeType: folderMime },
      child: { parents: ['selected'], mimeType: folderMime },
      file: { parents: ['child'], mimeType: 'text/plain' },
      outside: { parents: [], mimeType: folderMime },
    };
    const http = vi.fn<HttpFn>(async req => {
      const url = new URL(req.url); const id = url.pathname.split('/').pop()!;
      if (url.searchParams.get('fields') === 'parents,mimeType,trashed') return items[id] ? res(200, items[id]) : res(404, {});
      if (url.searchParams.has('q')) {
        const parent = /^'([^']+)' in parents/.exec(url.searchParams.get('q')!)?.[1];
        return res(200, { files: Object.entries(items).filter(([, value]) => value.parents.includes(parent!)).map(([id, value]) => ({ ...value, id, name: `${id}.md`, modifiedTime: 'now' })) });
      }
      if (url.searchParams.get('fields') === 'parents') return res(200, { parents: items[id]?.parents });
      return res(200, { id: 'created', parents: items[id]?.parents }, new Uint8Array([1]).buffer);
    });
    const drive = new DriveClient(http, token, 'root', { syncRoot: () => root });
    return { drive, http, items, setRoot: (value: string | null) => { root = value; }, root: () => root };
  }
  const operations: Array<[string, (d: DriveClient, id: string) => Promise<unknown>]> = [
    ['read text', (d, id) => d.readText(id)],
    ['read binary', (d, id) => d.readBinary(id)],
    ['revision', (d, id) => d.getRevision(id)],
    ['list', (d, id) => d.children(id)],
    ['update text', (d, id) => d.updateText(id, 'private note')],
    ['update binary', (d, id) => d.updateBinary(id, new ArrayBuffer(1), 'image/png')],
    ['create text', (d, id) => d.createFile(id, 'private.md', 'private note')],
    ['create binary', (d, id) => d.createBinaryFile(id, 'private.png', new ArrayBuffer(1), 'image/png')],
    ['create folder', (d, id) => d.createDriveFolder(id, 'private')],
    ['trash', (d, id) => d.trashFile(id, {})],
    ['move', (d, id) => d.moveFile(id, { addParentId: 'selected' })],
  ];
  it.each([
    ['bad/id', 'child'], ['file', '../outside'], ['root', 'child'], ['file', ''],
  ])('rejects unsafe verification IDs before making metadata requests', async (id, parentId) => {
    const { drive, http } = fixture();
    await expect(drive.verifySyncTarget(id, { parentId })).rejects.toThrow('Invalid scoped Drive item');
    expect(http).not.toHaveBeenCalled();
  });

  it('revalidates the root, target, and expected parent concurrently without sharing a later check', async () => {
    let release!: () => void; let started!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const allStarted = new Promise<void>(r => { started = r; });
    const items: Record<string, { name: string; parents: string[]; mimeType: string }> = {
      selected: { name: 'selected', parents: ['drive-root'], mimeType: folderMime },
      child: { name: 'child', parents: ['selected'], mimeType: folderMime },
      file: { name: 'file.md', parents: ['child'], mimeType: 'text/plain' },
    };
    const http = vi.fn<HttpFn>(async req => {
      if (http.mock.calls.length === 3) started();
      await gate;
      const id = new URL(req.url).pathname.split('/').pop()!;
      return res(200, items[id]);
    });
    const drive = new DriveClient(http, token, 'root', { syncRoot: () => 'selected' });
    const verify = drive.verifySyncTarget('file', { parentId: 'child', name: 'file.md', mimeType: 'text/plain' });
    await allStarted; expect(http).toHaveBeenCalledTimes(3);
    release(); await verify;
    items.file.parents = ['outside'];
    await expect(drive.verifySyncTarget('file', { parentId: 'child', name: 'file.md' })).rejects.toThrow('moved');
    expect(http).toHaveBeenCalledTimes(6);
  });

  it('checks every expected ancestor name and parent before using a projected path', async () => {
    const items: Record<string, { name: string; parents: string[]; mimeType: string }> = {
      selected: { name: 'LifeOS', parents: [], mimeType: folderMime },
      parent: { name: 'cafe\u0301', parents: ['selected'], mimeType: folderMime },
      child: { name: 'child', parents: ['parent'], mimeType: folderMime },
      file: { name: 'note.md', parents: ['child'], mimeType: 'text/markdown' },
      other: { name: 'other', parents: ['selected'], mimeType: folderMime },
    };
    const http = vi.fn<HttpFn>(async req => res(200, items[new URL(req.url).pathname.split('/').pop()!]));
    const drive = new DriveClient(http, token, 'root', { syncRoot: () => 'selected' });
    const expected = { parentId: 'child', name: 'note.md', path: 'café/child/note.md' };
    await drive.verifySyncTarget('file', expected);
    items.parent.name = 'renamed';
    await expect(drive.verifySyncTarget('file', expected)).rejects.toThrow('moved');
    items.parent.name = 'cafe\u0301'; items.parent.parents = ['other'];
    await expect(drive.verifySyncTarget('file', expected)).rejects.toThrow('moved');
  });

  it('drains the revalidation reads and rejects if the selected root changes', async () => {
    let root = 'selected'; let release!: () => void; let started!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const allStarted = new Promise<void>(r => { started = r; });
    const http = vi.fn<HttpFn>(async req => {
      if (http.mock.calls.length === 3) started();
      await gate;
      const id = new URL(req.url).pathname.split('/').pop()!;
      return res(200, { name: id === 'file' ? 'file.md' : id,
        parents: id === 'file' ? ['child'] : ['selected'], mimeType: id === 'file' ? 'text/plain' : folderMime });
    });
    const drive = new DriveClient(http, token, 'root', { syncRoot: () => root });
    const outcome = drive.verifySyncTarget('file', { parentId: 'child', name: 'file.md' }).then(() => undefined, error => error as unknown);
    await allStarted; root = 'other';
    let done = false; void outcome.then(() => { done = true; });
    await Promise.resolve(); expect(done).toBe(false);
    release(); expect(await outcome).toBeInstanceOf(Error);
  });

  it('rejects an expected parent outside the root even when another parent is inside', async () => {
    const { drive, items } = fixture();
    items.file.parents = ['outside', 'child'];
    await expect(drive.verifySyncTarget('file', { parentId: 'outside' })).rejects.toThrow('outside');
  });

  it.each(operations)('blocks outside %s before any content/list/write request', async (_name, operation) => {
    const { drive, http } = fixture();
    await expect(operation(drive, 'outside')).rejects.toThrow('outside');
    expect(http.mock.calls.every(([req]) => !req.method && new URL(req.url).searchParams.get('fields') === 'parents,mimeType,trashed')).toBe(true);
  });
  it.each([null, 'root'])('fails closed with selected root %s', async root => {
    const { drive, http, setRoot } = fixture(); setRoot(root);
    await expect(drive.readText('file')).rejects.toThrow();
    await expect(drive.createFile('outside', 'x', 'x')).rejects.toThrow();
    expect(http).not.toHaveBeenCalled();
  });
  it('allows new descendants and rechecks membership after a remote move', async () => {
    const { drive, items, http } = fixture();
    items.newfile = { parents: ['child'], mimeType: 'text/plain' };
    await drive.updateText('newfile', 'new content');
    expect(http.mock.calls.some(([req]) => req.method === 'PATCH')).toBe(true);
    http.mockClear(); items.newfile.parents = ['outside'];
    await expect(drive.readBinary('newfile')).rejects.toThrow('outside');
    await expect(drive.trashFile('newfile', {})).rejects.toThrow('outside');
    expect(http.mock.calls.some(([req]) => req.method || req.url.includes('alt=media'))).toBe(false);
  });
  it('allows listing and creation under the selected root, while refusing root edits', async () => {
    const { drive, http } = fixture();
    await drive.children('selected'); await drive.createDriveFolder('selected', 'new folder');
    http.mockClear();
    await expect(drive.trashFile('selected', {})).rejects.toThrow('itself');
    await expect(drive.updateText('selected', 'x')).rejects.toThrow('itself');
    await expect(drive.moveFile('selected', { addParentId: 'child' })).rejects.toThrow('itself');
    expect(http).not.toHaveBeenCalled();
  });
  it('rejects a move to an outside destination before PATCH', async () => {
    const { drive, http } = fixture();
    await expect(drive.moveFile('file', { addParentId: 'outside' })).rejects.toThrow('outside');
    expect(http.mock.calls.some(([req]) => req.method)).toBe(false);
  });
  it('checks root again after token acquisition immediately before sending content', async () => {
    const { http, root, setRoot } = fixture(); let calls = 0;
    const getToken = async () => { if (++calls === 4) setRoot('other'); return 'AT'; };
    const drive = new DriveClient(http, getToken, 'root', { syncRoot: root });
    await expect(drive.updateText('file', 'private content')).rejects.toThrow('changed');
    expect(http.mock.calls.some(([req]) => req.method)).toBe(false);
  });
  it('rejects an in-flight response from a previous root', async () => {
    const { root, setRoot, http } = fixture();
    const transport: HttpFn = async req => { const response = await http(req); if (req.url.includes('alt=media')) setRoot('other'); return response; };
    const drive = new DriveClient(transport, token, 'root', { syncRoot: root });
    await expect(drive.readText('file')).rejects.toThrow('changed');
  });
  it('blocks a switch away and back while the final upload token is pending', async () => {
    const { http } = fixture(); let identity = {}; let calls = 0;
    const getToken = async () => { if (++calls === 4) identity = {}; return 'AT'; };
    const drive = new DriveClient(http, getToken, 'root', { syncRoot: () => 'selected', scopeIdentity: () => identity });
    await expect(drive.updateText('file', 'private content')).rejects.toThrow('changed');
    expect(http.mock.calls.some(([req]) => req.method)).toBe(false);
  });
  it('refuses content through an ancestor that has been trashed', async () => {
    const { drive, items, http } = fixture(); items.child.trashed = true;
    await expect(drive.readText('file')).rejects.toThrow('trash');
    expect(http.mock.calls.some(([req]) => req.url.includes('alt=media'))).toBe(false);
  });
  it('enumerates only the selected subtree for name searches', async () => {
    const { drive, http } = fixture();
    expect((await drive.findByNames(['file.md', 'outside.md'])).map(f => f.id)).toEqual(['file']);
    const searches = http.mock.calls.map(([req]) => new URL(req.url).searchParams.get('q')).filter(Boolean);
    expect(searches).toEqual(["'selected' in parents and trashed=false", "'child' in parents and trashed=false"]);
  });
  it('allows outside reconciliation metadata and acknowledges 404 without sending trash', async () => {
    const { drive, http } = fixture();
    await drive.fileStatus('outside'); await drive.trashFile('missing', {});
    expect(http.mock.calls.some(([req]) => req.method)).toBe(false);
  });
  it('keeps unscoped folder picker reads available before a folder is selected', async () => {
    const { http } = fixture(); const browse = new DriveClient(http, token);
    await browse.children('root'); await browse.children('outside');
    expect(http).toHaveBeenCalledTimes(2);
    expect(new URL(http.mock.calls[0][0].url).searchParams.get('q')).toBe("'root' in parents and trashed=false");
  });
});


describe('durable concurrent-write preservation', () => {
  it.each(['text', 'binary'])('pins every uploaded %s revision in the upload request itself', async kind => {
    const http = vi.fn<HttpFn>(async () => res(200, { headRevisionId: 'R' }));
    const drive = new DriveClient(http, token);
    if (kind === 'text') await drive.updateText('F', 'edit');
    else await drive.updateBinary('F', new ArrayBuffer(1), 'application/pdf');
    expect(new URL(http.mock.calls[0][0].url).searchParams.get('keepRevisionForever')).toBe('true');
  });
});

describe('guarded deletion', () => {
  it('does not trash content edited since the durable deletion snapshot', async () => {
    const http = vi.fn<HttpFn>(async () => res(200, { etag: '"new"', headRevisionId: 'r2', mimeType: 'text/plain' }));
    await expect(new DriveClient(http, token).trashFile('F', { headRevisionId: 'r1' })).rejects.toThrow('Deletion conflict');
    expect(http.mock.calls.every(([request]) => !request.method)).toBe(true);
  });

  it('rejects a write racing between the baseline check and metadata PATCH', async () => {
    let trashed = false;
    const http = vi.fn<HttpFn>(async request => {
      if (!request.method) return res(200, { etag: '"r1"', headRevisionId: 'r1', mimeType: 'text/plain' });
      // Independent editor commits r2 after GET. A conditional metadata write fails.
      if (request.headers?.['If-Match'] === '"r1"') return res(412, {});
      trashed = true; return res(200, {});
    });
    await expect(new DriveClient(http, token).trashFile('F', { headRevisionId: 'r1' })).rejects.toThrow('Deletion conflict');
    expect(trashed).toBe(false);
    expect(http.mock.calls[1][0].body).toBe(JSON.stringify({ labels: { trashed: true } }));
  });

  it.each([{}, { headRevisionId: 'r1' }])('fails closed without a baseline or a strong ETag: %j', async baseline => {
    const http = vi.fn<HttpFn>(async () => res(200, { headRevisionId: 'r1', mimeType: 'text/plain' }));
    await expect(new DriveClient(http, token).trashFile('F', baseline)).rejects.toThrow('Deletion conflict');
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('never treats a folder ETag as protection for its descendants', async () => {
    const http = vi.fn<HttpFn>(async () => res(200, { etag: '"folder"', headRevisionId: 'r1', mimeType: 'application/vnd.google-apps.folder' }));
    await expect(new DriveClient(http, token).trashFile('D', { headRevisionId: 'r1' })).rejects.toThrow('Deletion conflict');
    expect(http).toHaveBeenCalledTimes(1);
  });
});


describe('deletion baseline precedence', () => {
  it('accepts a matching revision even when a text upload left a stale checksum', async () => {
    const http = vi.fn<HttpFn>(async request => res(200, request.method ? { id: 'F' } :
      { etag: '"r2"', headRevisionId: 'r2', md5Checksum: 'new-content', mimeType: 'text/plain' }));
    await new DriveClient(http, token).trashFile('F', { headRevisionId: 'r2', md5Checksum: 'old-content' });
    expect(http.mock.calls[1][0].headers?.['If-Match']).toBe('"r2"');
  });

  it('rejects an intervening revision even if its checksum matches stale metadata', async () => {
    const http = vi.fn<HttpFn>(async () => res(200, { etag: '"r3"', headRevisionId: 'r3', md5Checksum: 'old-content', mimeType: 'text/plain' }));
    await expect(new DriveClient(http, token).trashFile('F', { headRevisionId: 'r2', md5Checksum: 'old-content' })).rejects.toThrow('Deletion conflict');
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('accepts a checksum-only baseline when no revision was captured', async () => {
    const http = vi.fn<HttpFn>(async request => res(200, request.method ? { id: 'F' } :
      { etag: '"r2"', md5Checksum: 'content', mimeType: 'application/pdf' }));
    await new DriveClient(http, token).trashFile('F', { md5Checksum: 'content' });
    expect(http.mock.calls[1][0].method).toBe('PATCH');
  });
});
