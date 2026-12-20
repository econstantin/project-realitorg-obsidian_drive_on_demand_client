// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
const wire = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('node:https', () => ({ request: wire.request }));
import { desktopHttp } from './http';

function response(headers: Record<string, string> = {}, statusCode = 200) {
  const incoming = Object.assign(new PassThrough(), { headers, statusCode });
  const request = Object.assign(new EventEmitter(), {
    end: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn(),
  });
  wire.request.mockImplementationOnce((_url: URL, _options: unknown, ready: (stream: typeof incoming) => void) => {
    queueMicrotask(() => ready(incoming)); return request;
  });
  return { incoming, request };
}
describe('bounded desktop HTTP transport', () => {
  it('aborts a range-ignoring response before buffering an advertised large body', async () => {
    const f = response({ 'content-length': '999999999' });
    await expect(desktopHttp({ url: 'https://www.googleapis.com/drive/v3/files/generated?alt=media', maxResponseBytes: 1024 })).rejects.toThrow('response limit');
    expect(f.incoming.destroyed).toBe(true); expect(f.request.destroy).toHaveBeenCalled();
  });
  it('enforces the limit on chunked bytes and cleans up an aborted request', async () => {
    const f = response(); const pending = desktopHttp({ url: 'https://www.googleapis.com/drive/v3/files/generated', maxResponseBytes: 8 });
    const check = expect(pending).rejects.toThrow('response limit');
    await Promise.resolve(); f.incoming.write(Buffer.alloc(8)); f.incoming.write(Buffer.alloc(1));
    await check; expect(f.incoming.destroyed).toBe(true); expect(f.request.destroy).toHaveBeenCalled();
  });
  it('preserves status, headers and an exact bounded binary range', async () => {
    const f = response({ 'content-range': 'bytes 0-2/3' }, 206);
    const pending = desktopHttp({ url: 'https://www.googleapis.com/drive/v3/files/generated', maxResponseBytes: 3 });
    await Promise.resolve(); f.incoming.end(Buffer.from([0, 255, 2]));
    const result = await pending; expect(result.status).toBe(206); expect(result.headers?.['content-range']).toBe('bytes 0-2/3');
    expect(new Uint8Array(result.arrayBuffer)).toEqual(new Uint8Array([0, 255, 2]));
  });
  it('cancels an in-flight request without admitting more bytes', async () => {
    const f = response(); const controller = new AbortController();
    const pending = desktopHttp({ url: 'https://www.googleapis.com/drive/v3/files/generated', signal: controller.signal });
    const check = expect(pending).rejects.toThrow('cancelled'); await Promise.resolve(); controller.abort();
    await check; expect(f.incoming.destroyed).toBe(true); expect(f.request.destroy).toHaveBeenCalled();
  });
  it('does not follow redirects or forward credentials to another origin', async () => {
    const f = response({ location: 'https://untrusted.invalid/' }, 302); const before = wire.request.mock.calls.length;
    const pending = desktopHttp({ url: 'https://www.googleapis.com/drive/v3/files/generated' });
    await Promise.resolve(); f.incoming.end(); expect((await pending).status).toBe(302);
    expect(wire.request.mock.calls.length).toBe(before + 1);
    await expect(desktopHttp({ url: 'https://untrusted.invalid/' })).rejects.toThrow('destination');
  });
  it('parses bounded JSON and sends request bytes without exposing transport errors', async () => {
    const f = response({ 'content-type': 'application/json' });
    const pending = desktopHttp({ url: 'https://oauth2.googleapis.com/token', method: 'POST', body: 'generated=fixture' });
    await Promise.resolve(); f.incoming.end('{"ok":true}'); expect((await pending).json).toEqual({ ok: true });
    expect(f.request.end).toHaveBeenCalledWith('generated=fixture');
    const failed = response(); const failure = desktopHttp({ url: 'https://www.googleapis.com/drive/v3/files/generated' });
    const check = expect(failure).rejects.toThrow(/^Desktop HTTP request failed$/);
    failed.request.emit('error', new Error('sensitive session URL')); await check;
  });
  it('fails closed on construction errors and oversized request bodies', async () => {
    wire.request.mockImplementationOnce(() => { throw new Error('sensitive header value'); });
    await expect(desktopHttp({ url: 'https://www.googleapis.com/drive/v3/files/generated' })).rejects.toThrow(/^Desktop HTTP request failed$/);
    await expect(desktopHttp({ url: 'https://www.googleapis.com/drive/v3/files/generated', body: new ArrayBuffer(6 * 1024 * 1024 + 1) })).rejects.toThrow('request limit');
  });
});
