import { hasOnlyScope } from './drive-permissions';
import type { HttpFn } from '../http';
import type { TokenStore, TokenIssuer } from './token-store';
import { refreshAccessToken, type AppCredentials, type AccessTokenResult } from './google-oauth';

export interface DriveAuthOptions {
  /** Holds the account identity transaction open until token persistence completes. */
  commitConnection?: (accessToken: string, isCurrent: () => boolean, saveTokens: () => Promise<void>) => Promise<void>;
  http: HttpFn;
  /** When set, reject any grant with missing or additional permissions. */
  requiredScope?: string;
  store: TokenStore;
  /** BYO mode: the user's own Google client, used when configured. */
  byoCredentials?: () => AppCredentials | null;
  /** Built-in "Desktop app" client, for tokens issued by the on-device sign-in. */
  deviceCredentials: AppCredentials;
  /** Broker-issued tokens must never be sent to a desktop OAuth client. */
  brokerRefresh?: (refreshToken: string) => Promise<AccessTokenResult>;
  /** Verify the stable account identity before exposing any access token to Drive operations. */
  validateAccessToken?: (accessToken: string, isCurrent?: () => boolean) => Promise<void>;
}

/** Provides a valid Google access token, refreshed directly with Google on the device. */
export class ObsidianDriveAuth {
  private cached: { value: string; exp: number } | null = null;
  private generation = 0;
  private connections = new Set<Promise<void>>();
  private mutations: Promise<void> = Promise.resolve();

  constructor(private opts: DriveAuthOptions) {}

  private mutateSession(fn: () => Promise<void>): Promise<void> {
    const run = this.mutations.then(fn);
    this.mutations = run.catch(() => undefined);
    return run;
  }

  private async waitForConnections(): Promise<void> {
    // A keyed adapter can publish a candidate before its disk save settles.
    // Readers must not refresh that candidate until owner/token commit or rollback completes.
    while (this.connections.size > 0) await Promise.allSettled([...this.connections]);
  }

  async getAccessToken(): Promise<string> {
    await this.waitForConnections();
    const generation = this.generation;
    const now = Date.now();
    if (this.cached && this.cached.exp - 60_000 > now) return this.cached.value;

    const refresh = await this.opts.store.getRefresh();
    if (!refresh) throw new Error('NEED_INTERACTIVE_AUTH');

    const storedScope = await this.opts.store.getScope();
    if (generation !== this.generation) throw new Error('NEED_INTERACTIVE_AUTH');
    if (this.opts.requiredScope && !hasOnlyScope(storedScope, this.opts.requiredScope)) return this.forceReconnect();

    const byo = this.opts.byoCredentials?.() ?? null;
    const issuer = await this.opts.store.getIssuer();
    if (generation !== this.generation) throw new Error('NEED_INTERACTIVE_AUTH');
    const creds = byo ?? (issuer === 'device' ? this.opts.deviceCredentials : null);
    // Token issued by the former sign-in server (shut down): it can no longer be refreshed.
    if (issuer === 'broker' ? !this.opts.brokerRefresh : !creds) return this.forceReconnect();

    try {
      const r = issuer === 'broker'
        ? await this.opts.brokerRefresh!(refresh)
        : await refreshAccessToken(this.opts.http, refresh, creds!);
      if (generation !== this.generation) throw new Error('NEED_INTERACTIVE_AUTH');
      // RFC 6749 section 6 permits omitted scope when the original grant is unchanged.
      // Only a previously verified narrow grant can supply that fallback.
      if (this.opts.requiredScope && !hasOnlyScope(r.scope === undefined ? storedScope : r.scope, this.opts.requiredScope)) {
        return this.forceReconnect();
      }
      await this.opts.validateAccessToken?.(r.accessToken, () => generation === this.generation);
      if (generation !== this.generation) throw new Error('NEED_INTERACTIVE_AUTH');
      this.cached = { value: r.accessToken, exp: Date.now() + r.expiresIn * 1000 };
      return r.accessToken;
    } catch (e) {
      // Only access revoked or expired at Google forces a reconnection; a transient
      // outage keeps the access and is retried on the next tick.
      if (generation !== this.generation || !String(e).includes('invalid_grant')) throw e;
      return this.forceReconnect();
    }
  }

  private async forceReconnect(): Promise<never> {
    const generation = ++this.generation;
    this.cached = null;
    await this.mutateSession(async () => {
      if (generation !== this.generation) throw new Error('NEED_INTERACTIVE_AUTH');
      await this.opts.store.clear();
    });
    throw new Error('NEED_INTERACTIVE_AUTH');
  }

  async setRefresh(refreshToken: string, issuer: TokenIssuer, accessToken?: string, scope?: string, isCurrent: () => boolean = () => true): Promise<void> {
    const connection = this.saveConnection(refreshToken, issuer, accessToken, scope, isCurrent);
    this.connections.add(connection);
    try { await connection; } finally { this.connections.delete(connection); }
  }

  private async saveConnection(refreshToken: string, issuer: TokenIssuer, accessToken: string | undefined, scope: string | undefined, isCurrent: () => boolean): Promise<void> {
    const generation = ++this.generation;
    this.cached = null;
    if (this.opts.requiredScope && !hasOnlyScope(scope, this.opts.requiredScope)) return this.forceReconnect();
    const current = () => generation === this.generation && isCurrent();
    const saveTokens = () => this.mutateSession(async () => {
      if (!current()) throw new Error('NEED_INTERACTIVE_AUTH');
      await this.opts.store.setRefresh(refreshToken, issuer, scope, current);
      if (!current()) throw new Error('NEED_INTERACTIVE_AUTH');
    });
    if (this.opts.commitConnection) {
      if (!accessToken) throw new Error('Account verification requires an access token. Reconnect your account.');
      await this.opts.commitConnection(accessToken, current, saveTokens);
    } else {
      if (this.opts.validateAccessToken) {
        if (!accessToken) throw new Error('Account verification requires an access token. Reconnect your account.');
        await this.opts.validateAccessToken(accessToken, current);
      }
      await saveTokens();
    }
  }

  /** Is an account connected (refresh token present)? Used by the settings tab. */
  async isConnected(): Promise<boolean> {
    await this.waitForConnections();
    return (await this.opts.store.getRefresh()) !== null
      && (!this.opts.requiredScope || hasOnlyScope(await this.opts.store.getScope(), this.opts.requiredScope));
  }

  /** Disconnects the account: forgets the refresh token and the access token cache. */
  async disconnect(): Promise<void> {
    this.generation++;
    this.cached = null;
    await this.mutateSession(() => this.opts.store.clear());
  }

  /** Explicit same-device migration. Keep background refresh outside the entire
   * credential/token move, just as it waits for an interactive connection commit.
   * The first refresh still verifies scope and stable account identity. */
  async importStoredSession(importer: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
    const generation = ++this.generation;
    this.cached = null;
    const current = () => generation === this.generation;
    const connection = this.mutateSession(async () => {
      if (!current()) throw new Error('Authorization cancelled');
      await importer(current);
      if (!current()) throw new Error('Authorization cancelled');
    });
    this.connections.add(connection);
    try { await connection; } finally { this.connections.delete(connection); }
  }
}
