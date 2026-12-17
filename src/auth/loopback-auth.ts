import { Platform } from 'obsidian';

export interface LoopbackAuthOptions {
  state: string;
  timeoutMs?: number;
}

export interface LoopbackAuth {
  redirectUri: string;
  /** Rejects on timeout or close(); callers should await/catch this promise. */
  response: Promise<URL>;
  close(): void;
}

/** Desktop-only OAuth receiver. Importing this module does not load Node on mobile. */
export async function startLoopbackAuth(options: LoopbackAuthOptions): Promise<LoopbackAuth> {
  if (!options.state || options.state.length > 512) throw new Error('Invalid OAuth state');
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 30 * 60_000) throw new Error('Invalid OAuth timeout');
  if (!Platform.isDesktop) throw new Error('Google sign-in requires Obsidian desktop.');
  // Obsidian plugins are CommonJS in Electron's renderer; native import() uses Chromium's loader.
  const { createServer } = require('node:http') as typeof import('node:http');
  let settled = false;
  let resolveResponse!: (url: URL) => void;
  let rejectResponse!: (error: Error) => void;
  let timer: number | undefined;
  const response = new Promise<URL>((resolve, reject) => { resolveResponse = resolve; rejectResponse = reject; });
  // Cancellation can occur before the UI attaches its await handler. Keep that safe,
  // without changing the rejected promise returned to the caller.
  void response.catch(() => undefined);
  let host = '';
  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    const rejectRequest = (status: number) => {
      res.writeHead(status, { 'Connection': 'close', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      res.end('Invalid authorization callback');
    };
    if (settled || req.method !== 'GET' || req.headers.host !== host || req.headers['transfer-encoding']
      || (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) {
      rejectRequest(400); return;
    }
    const raw = req.url ?? '';
    if (raw.length > 8192 || !raw.startsWith('/') || raw.startsWith('//')) { rejectRequest(400); return; }
    let url: URL;
    try { url = new URL(raw, `http://${host}`); } catch { rejectRequest(400); return; }
    if (url.origin !== `http://${host}` || url.pathname !== '/' || url.hash) { rejectRequest(404); return; }
    const params = url.searchParams;
    const states = params.getAll('state');
    const codes = params.getAll('code');
    const errors = params.getAll('error');
    if (states.length !== 1 || states[0] !== options.state || codes.length > 1 || errors.length > 1
      || (codes.length === 1) === (errors.length === 1) || !(codes[0] || errors[0])) {
      rejectRequest(400); return;
    }
    settled = true;
    window.clearTimeout(timer);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'Connection': 'close',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    res.end('<!doctype html><html><head><title>Authorization received</title></head><body>Authorization received. You can close this window and return to Obsidian.</body></html>', shutdown);
    resolveResponse(url);
  });
  server.headersTimeout = 3000;
  server.requestTimeout = 5000;
  server.keepAliveTimeout = 1000;
  server.maxHeadersCount = 32;
  server.maxRequestsPerSocket = 1;
  // Includes idle/partial requests, so cancellation and timeout cannot leak sockets.
  const sockets = new Set<import('node:net').Socket>();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    if (sockets.size > 16) socket.destroy();
  });
  function shutdown(): void {
    window.clearTimeout(timer);
    server.close();
    for (const socket of sockets) socket.destroy();
  }
  function close(): void {
    if (!settled) {
      settled = true;
      const error = new Error('Authorization cancelled'); error.name = 'AbortError';
      rejectResponse(error);
    }
    shutdown();
  }
  server.on('error', error => {
    if (!settled) { settled = true; rejectResponse(error); }
    shutdown();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Loopback listener unavailable');
    host = `127.0.0.1:${address.port}`;
    timer = window.setTimeout(() => {
      if (!settled) { settled = true; rejectResponse(new Error('Authorization timed out')); }
      shutdown();
    }, timeoutMs);
    return { redirectUri: `http://${host}/`, response, close };
  } catch (error) { close(); throw error; }
}
