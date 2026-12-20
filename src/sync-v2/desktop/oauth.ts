import { setTimeout as scheduleTimeout, clearTimeout as cancelTimeout } from 'node:timers';
import { createServer, type Server } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import type { Http } from '../lab/google-drive';
export interface DeviceStorage { loadLocalStorage(key: string): unknown; saveLocalStorage(key: string, value: unknown): void }
export interface DesktopClient { clientId: string; clientSecret?: string }
interface Session { accessToken: string; refreshToken?: string; expiresAt: number; accountId: string }
const SCOPE = 'https://www.googleapis.com/auth/drive';
const PREFIX = 'drive-on-demand-v2-lab:';
/** Fresh desktop-only PKCE/state flow. Credentials remain vault-specific device
 * storage; no token/client secret is written to plugin data or tracked config. */
export class DesktopAuth {
  private connecting?: AbortController;
  private refreshing?: Promise<string>;
  private stopped = false;
  private generation = 0;
  constructor(private storage: DeviceStorage, private http: Http, private openExternal: (url: string) => Promise<void>, private now = Date.now) {}
  private get<T>(key: string): T | undefined { return this.storage.loadLocalStorage(PREFIX + key) as T | undefined; }
  private put(key: string, value: unknown): void { if (this.stopped) throw new Error('Authentication stopped'); this.storage.saveLocalStorage(PREFIX + key, value); }
  client(): DesktopClient | undefined { return this.get<DesktopClient>('client'); }
  setClient(client: DesktopClient): void {
    if (!/^[A-Za-z0-9_.-]+\.apps\.googleusercontent\.com$/.test(client.clientId)) throw new Error('Import a Google Desktop OAuth client');
    if (this.connected()) throw new Error('Disconnect before changing OAuth client');
    this.generation++; this.put('client', client);
  }
  accountId(): string | undefined { return this.get<string>('account'); }
  connected(): boolean { return Boolean(this.get<Session>('session')?.refreshToken || this.get<Session>('session')?.accessToken); }
  stop(): void { this.stopped = true; this.generation++; this.connecting?.abort(); }
  disconnect(): void { this.generation++; this.connecting?.abort(); this.put('session', null); }
  private async owner(accessToken: string): Promise<string> {
    const result = await this.http({ url: 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId)', headers: { Authorization: `Bearer ${accessToken}` } });
    const account = (result.json as { user?: { permissionId?: string } }).user?.permissionId;
    if (result.status !== 200 || !account) throw new Error('Could not verify the Google account');
    const expected = this.accountId(); if (expected && expected !== account) throw new Error('Sign in to the account already bound to this test vault');
    return account;
  }
  private async exchange(body: URLSearchParams, client: DesktopClient, previousRefresh?: string): Promise<Session> {
    body.set('client_id', client.clientId); if (client.clientSecret) body.set('client_secret', client.clientSecret);
    const result = await this.http({ url: 'https://oauth2.googleapis.com/token', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
    const token = result.json as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };
    if (result.status !== 200 || !token.access_token || typeof token.expires_in !== 'number') throw new Error('Google sign-in/refresh failed; reconnect to resume pending work');
    if ((token.scope !== undefined || !previousRefresh) && !token.scope?.split(' ').includes(SCOPE)) throw new Error('Google Drive folder scope was not granted');
    const accountId = await this.owner(token.access_token);
    return { accessToken: token.access_token, refreshToken: token.refresh_token ?? previousRefresh, expiresAt: this.now() + token.expires_in * 1000, accountId };
  }
  async connect(): Promise<void> {
    if (this.stopped) throw new Error('Authentication stopped');
    if (this.connecting) throw new Error('Google sign-in is already running');
    const client = this.client(); if (!client) throw new Error('Import a Desktop OAuth client JSON first');
    const controller = new AbortController(); this.connecting = controller; const generation = this.generation;
    const state = randomBytes(32).toString('base64url'); const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    let server: Server | undefined; let timer: ReturnType<typeof scheduleTimeout> | undefined;
    let rejectCode: (error: Error) => void = () => {};
    try {
      let resolveCode: (code: string) => void = () => {}; let consumed = false;
      const code = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
      void code.catch(() => undefined);
      let redirect = '';
      server = createServer((request, response) => {
        if (!redirect) { response.writeHead(503).end(); return; }
        let url: URL;
        try { url = new URL(request.url ?? '/', redirect || 'http://127.0.0.1'); }
        catch { response.writeHead(400).end(); return; }
        if (request.method !== 'GET' || url.pathname !== '/oauth2callback' || url.origin !== new URL(redirect).origin
          || request.headers.host !== new URL(redirect).host) { response.writeHead(404).end(); return; }
        if (consumed || url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== state) { response.writeHead(403).end('Invalid or expired sign-in'); return; }
        consumed = true;
        if (url.searchParams.getAll('code').length !== 1 || !url.searchParams.get('code') || url.searchParams.has('error')) {
          response.writeHead(400).end('Sign-in was not completed'); rejectCode(new Error('Google sign-in was declined')); return;
        }
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end('Sign-in received. Return to Obsidian.');
        resolveCode(url.searchParams.get('code')!);
      });
      await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(0, '127.0.0.1', resolve); });
      const address = server.address(); if (!address || typeof address === 'string') throw new Error('Could not start desktop callback');
      redirect = `http://127.0.0.1:${address.port}/oauth2callback`;
      controller.signal.addEventListener('abort', () => rejectCode(new Error('Google sign-in cancelled')), { once: true });
      timer = scheduleTimeout(() => controller.abort(), 120_000);
      const query = new URLSearchParams({ client_id: client.clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPE,
        code_challenge: challenge, code_challenge_method: 'S256', state, access_type: 'offline', prompt: 'consent' });
      if (controller.signal.aborted || this.stopped || generation !== this.generation) throw new Error('Google sign-in cancelled');
      await this.openExternal(`https://accounts.google.com/o/oauth2/v2/auth?${query}`);
      const value = await code;
      if (controller.signal.aborted || this.stopped || generation !== this.generation) throw new Error('Google sign-in cancelled');
      const session = await this.exchange(new URLSearchParams({ grant_type: 'authorization_code', code: value, code_verifier: verifier, redirect_uri: redirect }), client);
      if (controller.signal.aborted || this.stopped || generation !== this.generation) throw new Error('Google sign-in cancelled');
      this.put('account', session.accountId); this.put('session', session);
    } finally {
      if (timer) cancelTimeout(timer); server?.closeAllConnections(); server?.close(); this.connecting = undefined;
    }
  }
  async accessToken(): Promise<string> {
    if (this.stopped) throw new Error('Authentication stopped');
    const session = this.get<Session>('session'); const client = this.client();
    if (!session || !client) throw new Error('Connect Google in V2 test settings');
    if (session.expiresAt > this.now() + 60_000) return session.accessToken;
    if (!session.refreshToken) throw new Error('Reconnect Google to resume');
    if (!this.refreshing) {
      const generation = this.generation;
      this.refreshing = this.exchange(new URLSearchParams({ grant_type: 'refresh_token', refresh_token: session.refreshToken }), client, session.refreshToken)
        .then(next => { if (generation !== this.generation) throw new Error('Authentication changed during refresh'); this.put('session', next); return next.accessToken; }).finally(() => { this.refreshing = undefined; });
    }
    return this.refreshing;
  }
}
