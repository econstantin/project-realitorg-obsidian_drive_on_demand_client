import type { HttpFn } from '../http';

/** Google OAuth token endpoint (code exchange + refresh). */
export const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

export interface AppCredentials {
  clientId: string;
  clientSecret: string;
}

export interface CodeExchangeCredentials extends AppCredentials {
  redirectUri: string;
  /** PKCE verifier (device flow). */
  codeVerifier?: string;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope?: string;
}

export interface AccessTokenResult {
  accessToken: string;
  expiresIn: number;
  scope?: string;
}

interface GoogleTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function postForm(http: HttpFn, params: Record<string, string>): Promise<GoogleTokenResponse> {
  const res = await http({
    url: TOKEN_ENDPOINT,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  let j: GoogleTokenResponse = {};
  try {
    j = res.json<GoogleTokenResponse>();
  } catch {
    // non-JSON response (proxy, outage): detail = raw text
  }
  if (res.status !== 200) {
    // the code (invalid_grant…) stays in the message: it decides whether to reconnect
    const detail = [j.error, j.error_description].filter(Boolean).join(': ') || res.text;
    throw new Error(`Google token ${res.status}: ${detail}`);
  }
  return j;
}

/** Exchanges the authorization code for a set of tokens, directly with Google. */
export async function exchangeCodeForTokens(
  http: HttpFn,
  code: string,
  creds: CodeExchangeCredentials,
): Promise<TokenSet> {
  const params: Record<string, string> = {
    grant_type: 'authorization_code',
    code,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    redirect_uri: creds.redirectUri,
  };
  if (creds.codeVerifier) params.code_verifier = creds.codeVerifier;
  const j = await postForm(http, params);
  return {
    accessToken: j.access_token ?? '',
    refreshToken: j.refresh_token ?? '',
    expiresIn: j.expires_in ?? 0,
    scope: j.scope,
  };
}

/** Refreshes an access token directly with Google. */
export async function refreshAccessToken(
  http: HttpFn,
  refreshToken: string,
  creds: AppCredentials,
): Promise<AccessTokenResult> {
  const j = await postForm(http, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
  });
  return { accessToken: j.access_token ?? '', expiresIn: j.expires_in ?? 0, scope: j.scope };
}
