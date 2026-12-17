export interface ConsentUrlOptions {
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  /** PKCE S256 challenge (device flow). */
  codeChallenge?: string;
  /** Language of Google's sign-in pages (`hl`), the plugin's own language. */
  language?: string;
}

/** Google OAuth consent URL. `access_type=offline` + `prompt=consent`
 *  guarantee that a refresh_token is issued. */
export function buildConsentUrl(opts: ConsentUrlOptions): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: opts.scope,
    state: opts.state,
    access_type: 'offline',
    prompt: 'consent',
  });
  params.set('include_granted_scopes', 'false');
  if (opts.codeChallenge) {
    params.set('code_challenge', opts.codeChallenge);
    params.set('code_challenge_method', 'S256');
  }
  if (opts.language) params.set('hl', opts.language);
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}
