import { request as httpsRequest } from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { ClientRequest } from 'node:http';
import { setTimeout as scheduleTimeout, clearTimeout as cancelTimeout } from 'node:timers';
import type { Http, HttpResponse } from '../lab/google-drive';

const MAX_RESPONSE = 8 * 1024 * 1024;
/** Desktop-only transport. Enforce response budgets during reception, including
 * chunked/Range-ignoring responses. Never redirect authenticated requests. Node's
 * normal TLS certificate verification remains enabled; no insecure fallback. */
export const desktopHttp: Http = async input => {
  const url = new URL(input.url);
  if (url.protocol !== 'https:' || !['www.googleapis.com', 'oauth2.googleapis.com'].includes(url.hostname)
    || url.port || url.username || url.password) throw new Error('Unqualified HTTP destination');
  const limit = input.maxResponseBytes ?? MAX_RESPONSE;
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_RESPONSE) throw new Error('Invalid HTTP response limit');
  const bodySize = typeof input.body === 'string' ? Buffer.byteLength(input.body) : input.body?.byteLength ?? 0;
  if (bodySize > 6 * 1024 * 1024) throw new Error('Desktop HTTP request limit exceeded');
  if (input.signal?.aborted) throw new Error('Desktop HTTP request cancelled');
  return new Promise<HttpResponse>((resolve, reject) => {
    let incoming: IncomingMessage | undefined; let outgoing: ClientRequest | undefined; let finished = false;
    const chunks: Buffer[] = []; let received = 0;
    const cleanup = () => { cancelTimeout(deadline); input.signal?.removeEventListener('abort', abort); };
    const fail = (message: string) => {
      if (finished) return; finished = true; cleanup(); chunks.length = 0;
      incoming?.destroy(); outgoing?.destroy(); reject(new Error(message));
    };
    const abort = () => fail('Desktop HTTP request cancelled');
    const deadline = scheduleTimeout(() => fail('Desktop HTTP request timed out'), 60_000);
    try { outgoing = httpsRequest(url, { method: input.method ?? 'GET', headers: input.headers }, response => {
      incoming = response;
      if (finished) { response.destroy(); return; }
      response.on('error', () => fail('Desktop HTTP response interrupted'));
      response.on('aborted', () => fail('Desktop HTTP response interrupted'));
      const length = response.headers['content-length'];
      if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > limit)) { fail('Desktop HTTP response limit exceeded'); return; }
      const encoding = response.headers['content-encoding'];
      if (encoding && encoding !== 'identity') { fail('Unsupported HTTP content encoding'); return; }
      response.on('data', (chunk: Buffer) => {
        if (finished) return;
        received += chunk.length;
        if (received > limit) { fail('Desktop HTTP response limit exceeded'); return; }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (finished) return;
        if (length !== undefined && Number(length) !== received) { fail('Incomplete HTTP response'); return; }
        finished = true; cleanup();
        const bytes = Buffer.concat(chunks, received); chunks.length = 0;
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(response.headers)) if (value !== undefined) headers[key] = Array.isArray(value) ? value.join(', ') : value;
        let json: unknown;
        if (headers['content-type']?.includes('application/json')) { try { json = JSON.parse(bytes.toString('utf8')); } catch { json = undefined; } }
        resolve({ status: response.statusCode ?? 0, headers, json, arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
      });
    }); } catch { fail('Desktop HTTP request failed'); return; }
    outgoing.on('error', () => fail('Desktop HTTP request failed'));
    outgoing.setTimeout(15_000, () => fail('Desktop HTTP request timed out'));
    input.signal?.addEventListener('abort', abort, { once: true });
    if (input.signal?.aborted) { abort(); return; }
    try { outgoing.end(typeof input.body === 'string' ? input.body : input.body === undefined ? undefined : Buffer.from(input.body)); }
    catch { fail('Desktop HTTP request failed'); }
  });
};
