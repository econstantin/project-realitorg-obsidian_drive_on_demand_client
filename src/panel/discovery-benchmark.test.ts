import { describe, it, expect } from 'vitest';
import { discoveryFixture as fixture, item, metrics } from '../test-support/discovery-fixture';
import { hashContent } from '../util/content-hash';
import type { HttpRequest } from '../http';
import { errorText } from '../util/error-text';

function requestCounts(requests: HttpRequest[]) {
  const urls = requests.map(request => new URL(request.url));
  return {
    requests: urls.length,
    listings: urls.filter(url => url.pathname.endsWith('/files')).length,
    media: urls.filter(url => url.searchParams.get('alt') === 'media').length,
    metadata: urls.filter(url => url.pathname.includes('/files/') && url.searchParams.get('alt') !== 'media').length,
    changes: urls.filter(url => url.pathname.includes('/changes')).length,
  };
}

// Opt in explicitly: this runs a large synthetic provider simulation, not a device benchmark.
describe.skipIf(!process.env.SYNC_BENCHMARK)('representative sync benchmark', () => {
  it('retries one blocked directory without rereading the completed tree', async () => {
    const dirs = Array.from({ length: 100 }, (_, i) => item(`D${i}`, `folder-${i}`, 'ROOT', true));
    const files = Array.from({ length: 1000 }, (_, i) => item(`N${i}`, `file-${i}.md`, `D${i % dirs.length}`));
    const f = await fixture([...dirs, ...files, item('DUPLICATE', 'file-99.md', 'D99')]);
    f.replayable(); await expect(f.scanner.scan()).rejects.toThrow('Ambiguous Drive path');
    const restarted = await f.restart(); f.requests.length = 0;
    const start = performance.now(), saves = metrics.saves, bytes = metrics.bytes;
    await expect(restarted.scanner.scan()).rejects.toThrow('Ambiguous Drive path');
    const counts = requestCounts(f.requests);
    console.log(JSON.stringify({ resumedBlockedFolder: { ms: Math.round(performance.now() - start), ...counts,
      saves: metrics.saves - saves, bytes: metrics.bytes - bytes } }));
    expect(counts.listings).toBe(1); expect(counts.media).toBe(0); expect(counts.requests).toBeLessThan(25);
    expect(f.files.size).toBe(990);
    expect((await f.checkpoints.cursor.load()).changesToken).toBeUndefined();
  }, 120000);

  it('reports onboarding and repeat discovery costs', async () => {
    const dirs = Array.from({ length: 537 }, (_, i) => item(`D${i}`, `folder-${i}`, 'ROOT', true));
    const files = Array.from({ length: 4848 }, (_, i) => item(`N${i}`, `file-${i}.${i < 1235 ? 'md' : 'pdf'}`, `D${i % dirs.length}`));
    const items = [...dirs, ...files];
    const f = await fixture(items);
    const measure = async (allowError = false) => {
      const start = performance.now(), first = f.requests.length, saves = metrics.saves, bytes = metrics.bytes;
      let error: string | undefined;
      try { await f.scanner.scan(); }
      catch (cause) { if (!allowError) throw cause; error = errorText(cause); }
      const requests = f.requests.slice(first);
      return { error, ms: Math.round(performance.now() - start), ...requestCounts(requests),
        saves: metrics.saves - saves, bytes: metrics.bytes - bytes };
    };
    const initial = await measure(); const repeat = await measure();
    const external = item('EXTERNAL', 'external.md', 'UNRELATED');
    f.metas.set('UNRELATED', item('UNRELATED', 'unrelated', 'DRIVEROOT', true));
    f.metas.set('DRIVEROOT', { ...item('DRIVEROOT', 'My Drive', 'ROOT', true), parents: [] });
    f.metas.set(external.id, external); f.changes([external]);
    const unrelated = await measure();
    files[0].headRevisionId = 'r2';
    f.setRemoteText(files[0].id, 'edited note');
    f.changes([files[0]]);
    const trackedEdit = await measure();
    const added = [item('NEWF', 'new-folder', 'D0', true), item('NEWN', 'new.md', 'NEWF')];
    items.push(...added); f.changes(added);
    for (const entry of added) f.metas.set(entry.id, entry);
    const incremental = await measure();
    f.failChanges(503);
    const changesError = await measure(true);
    f.time(15_000);
    const repeatedError = await measure(true);
    f.time(30_000);
    const retriedError = await measure(true);
    console.log(JSON.stringify({ initial, repeat, unrelated, trackedEdit, incremental, changesError, repeatedError, retriedError, downloaded: f.files.size }));
    expect(changesError.error).toContain('503');
    expect(repeatedError.error).toContain('503');
    expect(changesError.listings).toBe(0);
    expect(repeatedError.requests).toBe(0);
    expect(retriedError).toMatchObject({ changes: 1, listings: 0 });
    expect(trackedEdit.listings).toBe(0);
    expect(trackedEdit.media).toBe(1);
    expect(f.files.get('folder-0/file-0.md')).toBe('edited note');
    expect(f.files.size).toBe(1236);
    const durable = await f.restart();
    for (let i = 0; i < 1235; i++) {
      const path = `folder-${i % dirs.length}/file-${i}.md`;
      const expected = i === 0 ? 'edited note' : 'downloaded note';
      expect(f.files.get(path)).toBe(expected);
      expect(durable.state.isSynced(path)).toBe(true);
      expect(durable.index.get(path)).toMatchObject({ driveId: `N${i}`, hydrated: true,
        headRevisionId: i === 0 ? 'r2' : 'r', syncedHash: hashContent(expected) });
    }
    expect(f.files.get('folder-0/new-folder/new.md')).toBe('downloaded note');
    expect(f.index.get('folder-0/new-folder/new.md')).toMatchObject({ driveId: 'NEWN', hydrated: true, headRevisionId: 'r' });
    expect(f.index.get('folder-0/file-0.md')?.headRevisionId).toBe('r2');
    expect((await f.checkpoints.cursor.load()).changesToken).toBe('next');
  }, 300000);

  it('reports a note-heavy folder', async () => {
    const items = [item('DIR', 'notes', 'ROOT', true), ...Array.from({ length: 150 }, (_, i) => item(`N${i}`, `note-${i}.md`, 'DIR'))];
    const f = await fixture(items);
    const start = performance.now(), saves = metrics.saves, bytes = metrics.bytes;
    await f.scanner.scan();
    console.log(JSON.stringify({ noteHeavy: { ms: Math.round(performance.now() - start), ...requestCounts(f.requests), saves: metrics.saves - saves, bytes: metrics.bytes - bytes, downloaded: f.files.size } }));
    for (let i = 0; i < 150; i++) {
      expect(f.files.get(`notes/note-${i}.md`)).toBe('downloaded note');
      expect(f.state.isSynced(`notes/note-${i}.md`)).toBe(true);
    }
  }, 120000);
});
