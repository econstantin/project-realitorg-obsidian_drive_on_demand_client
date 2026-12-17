import type { HttpFn } from '../http';
import type { TokenStore, TokenIssuer } from './token-store';
import { refreshAccessToken, type AppCredentials } from './google-oauth';

export interface DriveAuthOptions {
  http: HttpFn;
  store: TokenStore;
  /** BYO mode: the user's own Google client, used when configured. */
  byoCredentials?: () => AppCredentials | null;
  /** Built-in "Desktop app" client, for tokens issued by the on-device sign-in. */
  deviceCredentials: AppCredentials;
  /** Verify the stable account identity before exposing any access token to Drive operations. */
  validateAccessToken?: (accessToken: string) => Promise<void>;
}

/** Provides a valid Google access token, refreshed directly with Google on the device. */
export class ObsidianDriveAuth {
  private cached: { value: string; exp: number } | null = null;
  private generation = 0;
  private mutations: Promise<void> = Promise.resolve();

  constructor(private opts: DriveAuthOptions) {}

  private mutateSession(fn: () => Promise<void>): Promise<void> {
    const run = this.mutations.then(fn);
    this.mutations = run.catch(() => undefined);
    return run;
  }

  async getAccessToken(): Promise<string> {
    const generation = this.generation;
    const now = Date.now();
    if (this.cached && this.cached.exp - 60_000 > now) return this.cached.value;

    const refresh = await this.opts.store.getRefresh();
    if (!refresh) throw new Error('NEED_INTERACTIVE_AUTH');

    const byo = this.opts.byoCredentials?.() ?? null;
    const issuer = await this.opts.store.getIssuer();
    if (generation !== this.generation) throw new Error('NEED_INTERACTIVE_AUTH');
    const creds = byo ?? (issuer === 'device' ? this.opts.deviceCredentials : null);
    // Token issued by the former sign-in server (shut down): it can no longer be refreshed.
    if (!creds) return this.forceReconnect();

    try {
      const r = await refreshAccessToken(this.opts.http, refresh, creds);
      if (generation !== this.generation) throw new Error('NEED_INTERACTIVE_AUTH');
      await this.opts.validateAccessToken?.(r.accessToken);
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

  async setRefresh(refreshToken: string, issuer: TokenIssuer, accessToken?: string): Promise<void> {
    const generation = ++this.generation;
    this.cached = null;
    if (this.opts.validateAccessToken) {
      if (!accessToken) throw new Error('Account verification requires an access token. Reconnect your account.');
      await this.opts.validateAccessToken(accessToken);
    }
    await this.mutateSession(async () => {
      if (generation !== this.generation) throw new Error('NEED_INTERACTIVE_AUTH');
      await this.opts.store.setRefresh(refreshToken, issuer);
      if (generation !== this.generation) throw new Error('NEED_INTERACTIVE_AUTH');
      this.cached = null;
    });
  }

  /** Is an account connected (refresh token present)? Used by the settings tab. */
  async isConnected(): Promise<boolean> {
    return (await this.opts.store.getRefresh()) !== null;
  }

  /** Disconnects the account: forgets the refresh token and the access token cache. */
  async disconnect(): Promise<void> {
    this.generation++;
    this.cached = null;
    await this.mutateSession(() => this.opts.store.clear());
  }
}
