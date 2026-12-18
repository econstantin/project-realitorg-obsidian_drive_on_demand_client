# Personal Cloud Run authentication service

Local implementation only. No cloud resource is provisioned by these files.

Run `npm test` in this directory (Node 22 or newer). Tests open loopback HTTP and
inject a fake Google transport. `npm start` starts the production HTTPS-configured
service on `PORT` (8080 by default); TLS terminates at Cloud Run.

Configure these environment variables, using Secret Manager for secrets:

- `PUBLIC_BASE_URL`: exact HTTPS service origin, without trailing slash or path.
- `GOOGLE_CLIENT_ID`: a separate Web application client in your existing project.
- `GOOGLE_CLIENT_SECRET`: its secret, never placed in the plugin.
- `BROKER_ACCESS_KEY`: random base64url key, at least 43 characters. Configure it
  privately on each authorized device as well. This is personal-service access,
  not a Google credential. Do not paste it into chat or commit it.
- `STATE_KEY`: base64url encoding of 32 random bytes, for AES-GCM tickets/state.

Generate keys locally with Node's `crypto.randomBytes(32).toString('base64url')`
and save directly to a protected local file or secret store. Keep the two keys
independent. Do not put secrets in command arguments, logs or tracked files.

The fixed Google redirect is `PUBLIC_BASE_URL/oauth/callback`. The service needs
public HTTPS reachability for Google/browser callbacks; all token API operations
require the access key in the Authorization Bearer header. No CORS permissions are
provided. Obsidian uses its native request transport.

## Protocol

- `POST /v1/start`: `{transaction, challenge, language?}` returns
  `{authorizationUrl, expiresAt}`. Transaction and S256 challenge are 43-character
  base64url strings. Ten-minute sealed OAuth state binds both.
- `GET /oauth/callback`: verifies state, seals an opaque ticket, and displays a
  user-clicked `obsidian://drive-on-demand-auth?transaction=…&ticket=…` link. Raw
  authorization codes and tokens are not in that link. The ticket expires with
  the original state.
- `POST /v1/redeem`: `{transaction,ticket,verifier}` verifies the binding, exchanges
  the code with Google using PKCE and the server-side Web secret, and returns
  `{accessToken,refreshToken,expiresIn,scope}`. Google enforces authorization-code
  single use. No tokens or transactions are stored by this service.
- `POST /v1/refresh`: `{refreshToken}` returns `{accessToken,expiresIn,scope?}`.
  Refresh tokens stay stored on the device but pass through this trusted service.
- `GET /health`: public health response, no configuration or secrets.

Errors are JSON `{error}` with safe fixed codes; `invalid_grant` is preserved to
signal reconnect. Other provider bodies are not returned. Responses are no-store.
There are no application request logs. If a redemption succeeds at Google but its
response is lost before the plugin durably saves it, sign in again. Statelessness
means it cannot recover the first response or offer foreground completion polling.
The protocol does not bypass account restrictions or verification requirements.

## Required before live use

Cloud Run's platform request logs can record the callback URL, including Google's
code and sealed state. Configure a request-log exclusion for this service before
live authorization, and ensure load balancers/tracing/access logs do not capture
callback query strings, token API bodies, Authorization headers or response bodies.
No cloud settings are changed by the implementation or tests. Exclusions and
service deployment require explicit user approval.

Restrict the runtime identity to its own secrets, use request-based billing and
zero minimum instances for a personal trial, and configure appropriate cost and
abuse controls before exposing it. The pairing key is required even though the
Cloud Run ingress itself must accept callbacks without IAM authentication.

Cloud Run restarts and multiple instances work because transactions are sealed,
not kept in process memory. Rotating STATE_KEY invalidates pending attempts;
rotating BROKER_ACCESS_KEY requires updating each device. The official Google Node authentication library includes a
[Web-client PKCE sample](https://github.com/googleapis/google-auth-library-nodejs/blob/main/samples/oauth2-codeVerifier.js)
and its [token exchange implementation](https://github.com/googleapis/google-auth-library-nodejs/blob/main/src/auth/oauth2client.ts)
sends both the verifier and confidential client secret. This supports the chosen
protocol. Google consent and Safari/Obsidian return succeeded in an authorized iPhone trial.
See [trial results and remaining validation](../docs/setup-cloud-run.md#trial-results-and-remaining-validation).
