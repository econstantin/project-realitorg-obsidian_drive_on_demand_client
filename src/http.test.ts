import { describe, it, expect, vi } from 'vitest';
import { requestUrl } from 'obsidian';
import { obsidianHttp } from './http';
import { isNetworkError, NetworkError } from './util/network-error';

vi.mock('obsidian', () => ({ requestUrl: vi.fn() }));

describe('HTTP transport error boundary', () => {
  it('classifies arbitrary native transport rejections as network failures', async () => {
    vi.mocked(requestUrl).mockRejectedValueOnce(new Error('unrecognized native transport failure'));
    const failure = await obsidianHttp({ url: 'https://www.googleapis.com/drive/v3/files' }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(NetworkError);
    expect(isNetworkError(failure)).toBe(true);
  });

  it('does not turn response parsing failures into connectivity loss', async () => {
    vi.mocked(requestUrl).mockResolvedValueOnce({ status: 200, text: 'invalid json', arrayBuffer: new ArrayBuffer(0) } as never);
    const response = await obsidianHttp({ url: 'https://www.googleapis.com/drive/v3/files' });
    let failure: unknown;
    try { response.json(); } catch (e) { failure = e; }
    expect(failure).toBeInstanceOf(SyntaxError);
    expect(isNetworkError(failure)).toBe(false);
  });
});
