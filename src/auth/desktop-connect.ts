import { createPkce } from './device-oauth';
import { genId } from './state';
import { buildConsentUrl } from './oauth-url';
import { DRIVE_SCOPE, hasOnlyScope } from './drive-permissions';
import { exchangeCodeForTokens, type AppCredentials, type TokenSet } from './google-oauth';
import { startLoopbackAuth, type LoopbackAuth } from './loopback-auth';
import type { HttpFn } from '../http';

interface DesktopConnectOptions {
  http: HttpFn;
  credentials: AppCredentials;
  language?: string;
  openBrowser: (url: string) => void;
  /** Called only after callback validation and a verified required Drive token response. */
  save: (tokens: TokenSet, isCurrent: () => boolean) => Promise<void>;
  receiver?: typeof startLoopbackAuth;
}

/** One browser authorization at a time. Cancellation never accepts a late code exchange. */
export class DesktopGoogleConnect {
  private generation = 0;
  private receiver?: LoopbackAuth;
  constructor(private options: DesktopConnectOptions) {}

  cancel(): void {
    this.generation++;
    this.receiver?.close();
    this.receiver = undefined;
  }

  async connect(): Promise<void> {
    this.cancel();
    const generation = this.generation;
    const isCurrent = () => generation === this.generation;
    const check = () => { if (!isCurrent()) { const error = new Error('Authorization cancelled'); error.name = 'AbortError'; throw error; } };
    const { verifier, challenge } = await createPkce();
    check();
    const state = genId();
    const receiver = await (this.options.receiver ?? startLoopbackAuth)({ state });
    if (!isCurrent()) { receiver.close(); check(); }
    this.receiver = receiver;
    try {
      this.options.openBrowser(buildConsentUrl({
        clientId: this.options.credentials.clientId, redirectUri: receiver.redirectUri,
        scope: DRIVE_SCOPE, state, codeChallenge: challenge, language: this.options.language,
      }));
      const callback = await receiver.response;
      check();
      // The loopback receiver verifies state and rejects duplicate/ambiguous values.
      if (callback.searchParams.has('error')) throw new Error('Google authorization was declined. No connection was saved.');
      const code = callback.searchParams.get('code');
      if (!code) throw new Error('Google did not return an authorization code.');
      const tokens = await exchangeCodeForTokens(this.options.http, code, {
        ...this.options.credentials, redirectUri: receiver.redirectUri, codeVerifier: verifier,
      });
      check();
      if (!tokens.accessToken || !tokens.refreshToken || !hasOnlyScope(tokens.scope, DRIVE_SCOPE)) {
        throw new Error('Google did not grant the Drive permission required for automatic folder sync. Reconnect and approve Drive access.');
      }
      await this.options.save(tokens, isCurrent);
      check();
    } finally {
      receiver.close();
      if (this.receiver === receiver) this.receiver = undefined;
    }
  }
}
