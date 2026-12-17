import { requestUrl } from 'obsidian';
import { withTimeout } from './util/timeout';
import { NetworkError } from './util/network-error';

const REQUEST_TIMEOUT_MS = 60_000;

export interface HttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
}

export interface HttpResponse {
  status: number;
  text: string;
  arrayBuffer?: ArrayBuffer;
  json<T = unknown>(): T;
}

export type HttpFn = (req: HttpRequest) => Promise<HttpResponse>;

/** Transport based on Obsidian's requestUrl (bypasses the CORS of the mobile webview).
 *  throw: false => we read the status ourselves instead of throwing on 4xx/5xx. */
export const obsidianHttp: HttpFn = async (req) => {
  const res = await withTimeout(
    requestUrl({
      url: req.url,
      method: req.method ?? 'GET',
      headers: req.headers,
      body: req.body,
      throw: false,
    }),
    REQUEST_TIMEOUT_MS,
    `${req.method ?? 'GET'} ${req.url.split('?')[0]}`,
  ).catch((error: unknown) => { throw new NetworkError(String(error)); });
  return {
    status: res.status,
    arrayBuffer: res.arrayBuffer,
    text: res.text,
    json<T = unknown>(): T {
      return JSON.parse(res.text) as T;
    },
  };
};
