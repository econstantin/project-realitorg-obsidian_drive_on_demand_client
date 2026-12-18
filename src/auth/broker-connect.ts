import type { HttpFn } from '../http';
import type { PersistAdapter } from './token-store';
import { createPkce } from './device-oauth';
import { genId } from './state';
import { DRIVE_SCOPE, hasOnlyScope } from './drive-permissions';
import type { TokenSet, AccessTokenResult } from './google-oauth';

export interface BrokerConfig { url: string; accessKey: string }
interface Pending { transaction: string; verifier: string; url: string; expiresAt: number }
const TTL = 10 * 60_000;
const ID = /^[A-Za-z0-9_-]{43}$/;

/** Only an explicitly configured HTTPS origin can receive authentication material. */
export function validateBrokerConfig(config: BrokerConfig): BrokerConfig {
  const url = new URL(config.url.trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('The authentication service URL must be an HTTPS origin without a path.');
  }
  const accessKey = config.accessKey.trim();
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(accessKey)) throw new Error('The service access key must contain 43–128 URL-safe characters.');
  return { url: url.origin, accessKey };
}

async function post(http: HttpFn, config: BrokerConfig, path: string, body: unknown): Promise<Record<string, unknown>> {
  const checked = validateBrokerConfig(config);
  const response = await http({ url: `${checked.url}${path}`, method: 'POST',
    headers: { Authorization: `Bearer ${checked.accessKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  // Never display a response body from an authentication intermediary.
  if (response.status !== 200) {
    if (response.status === 401) throw new Error('Authentication service access was rejected. Check this device’s service configuration.');
    if (response.status === 400) {
      let code: unknown;
      try { code = response.json<{ error?: unknown }>().error; } catch { /* safe generic error below */ }
      if (code === 'invalid_grant') throw new Error('Google token invalid_grant. Reconnect your account.');
    }
    throw new Error(`Authentication service request failed (${response.status}). Retry or start a new connection.`);
  }
  try { return response.json<Record<string, unknown>>(); }
  catch { throw new Error('Invalid authentication service response.'); }
}

function accessResult(result: Record<string, unknown>): AccessTokenResult {
  if (typeof result.accessToken !== 'string' || !result.accessToken || result.accessToken.length > 16384
    || typeof result.expiresIn !== 'number' || !Number.isFinite(result.expiresIn) || result.expiresIn <= 0
    || result.expiresIn > 86400 || (result.scope !== undefined && typeof result.scope !== 'string')) {
    throw new Error('Invalid authentication service token response.');
  }
  return { accessToken: result.accessToken, expiresIn: result.expiresIn, scope: result.scope };
}

export async function refreshBrokerToken(http: HttpFn, config: BrokerConfig, refreshToken: string): Promise<AccessTokenResult> {
  return accessResult(await post(http, config, '/v1/refresh', { refreshToken }));
}

interface BrokerConnectOptions {
  http: HttpFn;
  config: () => BrokerConfig | null;
  pending: PersistAdapter;
  openBrowser: (url: string) => void;
  save: (tokens: TokenSet, isCurrent: () => boolean) => Promise<void>;
  language?: string;
  now?: () => number;
}

/** Pending PKCE proof stays on this device across browser switching and app restart.
 * Google consumes each code once. A lost redemption response requires fresh consent. */
export class BrokerGoogleConnect {
  private generation = 0;
  private busy = false;
  private writes: Promise<void> = Promise.resolve();
  constructor(private options: BrokerConnectOptions) {}
  private write(value: Record<string, unknown>): Promise<void> {
    const work = this.writes.then(() => this.options.pending.save(value));
    this.writes = work.catch(() => undefined);
    return work;
  }
  async cancel(): Promise<void> { this.generation++; await this.write({}); }
  /** Invalidate this process's work without erasing a cold-launch transaction. */
  suspend(): void { this.generation++; }
  private currentConfig(): BrokerConfig {
    const config = this.options.config();
    if (!config) throw new Error('Configure this device’s authentication service first.');
    return validateBrokerConfig(config);
  }
  async start(): Promise<void> {
    const generation = ++this.generation;
    await this.write({});
    if (generation !== this.generation) return;
    const config = this.currentConfig();
    const { verifier, challenge } = await createPkce();
    const transaction = genId();
    const expiresAt = (this.options.now?.() ?? Date.now()) + TTL;
    const result = await post(this.options.http, config, '/v1/start', { transaction, challenge, language: this.options.language });
    if (generation !== this.generation) return;
    if (typeof result.authorizationUrl !== 'string') throw new Error('Invalid authentication service response.');
    const consent = new URL(result.authorizationUrl);
    // An intermediary cannot send the user to a fake consent page or change the requested scope/proof.
    if (consent.origin !== 'https://accounts.google.com' || consent.pathname !== '/o/oauth2/v2/auth'
      || consent.username || consent.password || consent.hash || consent.searchParams.getAll('scope').length !== 1
      || consent.searchParams.get('scope') !== DRIVE_SCOPE || consent.searchParams.get('code_challenge') !== challenge
      || consent.searchParams.get('code_challenge_method') !== 'S256'
      || consent.searchParams.get('redirect_uri') !== `${config.url}/oauth/callback`) {
      throw new Error('The authentication service returned an unexpected Google consent URL.');
    }
    await this.write({ transaction, verifier, url: config.url, expiresAt });
    if (generation !== this.generation) return;
    this.options.openBrowser(consent.href);
  }
  async complete(params: Record<string, string>): Promise<boolean> {
    if (this.busy || !ID.test(params.transaction ?? '') || typeof params.ticket !== 'string' || params.ticket.length > 8192) return false;
    this.busy = true;
    const generation = this.generation;
    try {
      await this.writes;
      const value = await this.options.pending.load();
      const pending = value as unknown as Pending;
      const config = this.currentConfig();
      const now = this.options.now?.() ?? Date.now();
      if (pending.transaction !== params.transaction || pending.url !== config.url || !/^[A-Za-z0-9_-]{43,128}$/.test(pending.verifier ?? '')
        || typeof pending.expiresAt !== 'number' || pending.expiresAt <= now || pending.expiresAt > now + TTL) return false;
      const current = () => generation === this.generation && this.options.config()?.url === config.url;
      const result = await post(this.options.http, config, '/v1/redeem', {
        transaction: pending.transaction, verifier: pending.verifier, ticket: params.ticket,
      });
      if (!current()) return false;
      const token = accessResult(result);
      if (typeof result.refreshToken !== 'string' || !result.refreshToken || result.refreshToken.length > 16384
        || !hasOnlyScope(token.scope, DRIVE_SCOPE)) throw new Error('Google did not grant the required Drive permission. Start a new connection.');
      await this.options.save({ ...token, refreshToken: result.refreshToken }, current);
      if (!current()) return false;
      await this.write({});
      return true;
    } finally { this.busy = false; }
  }
}
