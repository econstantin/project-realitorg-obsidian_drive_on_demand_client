# Personal Cloud Run setup walkthrough

The service and plugin passed local automated checks and a live iPhone trial,
including Google consent and the return to Obsidian. The simultaneous-device sync findings in
[the sync plan](mobile-sync-plan.md) remain separate work.

## Local verification

From the repository root:

```sh
npm test
npm run check
npm run lint
npm run build
npm --prefix auth-service test
node --check auth-service/service.mjs
node --check auth-service/server.mjs
```

Some tests open loopback listeners. Google responses are faked; these commands
do not authorize an account, deploy a service, or change cloud settings.
The cross-boundary test drives the real local HTTP service with the plugin
connector, including a simulated cold launch and refresh.

## Review before changing Google Cloud

Use the existing personal Google Cloud project. Keep the working Desktop OAuth
client and Google account protections. The proposed new resources are:

- One Cloud Run service, named `obsidian-drive-auth`, in one chosen region.
- One Web application OAuth client in the same project, with the existing Drive
  API and `https://www.googleapis.com/auth/drive` consent configuration.
- Three Secret Manager secrets: Web client secret, broker access key, sealing key.
- A dedicated runtime service account with access only to those three secrets.
- Cloud Build/Artifact Registry resources for deploying the service source.
- A narrowly scoped callback request-log exclusion, explained below.

Billing must be enabled for Cloud Run. Use request-based billing, zero minimum
instances and a small maximum instance count for a personal trial. Budget alerts
are useful but are not a hard spending cap. No database, VM or custom domain is
required by this implementation.

**Approval checkpoint:** creating resources, enabling APIs/billing, granting
permissions, editing OAuth settings, configuring logging or deploying requires
explicit user approval. These instructions do not authorize those changes.

## Google setup, after approval

1. Open Google Cloud Console and select the existing project. Confirm the project
   ID, billing status and proposed region. Enable the Cloud Run, Cloud Build,
   Artifact Registry and Secret Manager APIs as needed. Leave Drive enabled.
2. In Google Auth Platform → Clients, create a **Web application** client. Use the
   existing personal consent configuration. Keep the Desktop client; an iOS client
   is not needed for this service. The final authorized redirect will be the exact
   deployed service origin followed by `/oauth/callback`. If the console permits,
   leave the redirect list empty until the service URL is known.
3. Save the Web secret privately in Secret Manager. Generate two independent
   cryptographically random 32-byte base64url keys locally and save them privately:
   the broker access key and AES-GCM sealing key. Never paste secrets, tokens,
   codes or callback links into chat. The broker access key is also entered locally
   in Obsidian; the Web secret and sealing key stay server-side.
4. Create the dedicated runtime identity and grant it Secret Accessor only on
   those three secrets. Configure the service using the variables listed in
   [auth-service/README.md](../auth-service/README.md). Use pinned secret versions.
5. Before live authorization, configure logging so callback query strings are
   not retained by request-log sinks or exported elsewhere. Cloud Run request logs
   can contain Google's code in the URL. The application does not log requests or
   token responses. A sample exclusion filter for this service is:

   ```text
   resource.type="cloud_run_revision"
   resource.labels.service_name="obsidian-drive-auth"
   log_id("run.googleapis.com/requests")
   httpRequest.requestUrl =~ "/oauth/callback([?]|$)"
   ```

   Apply it to every relevant sink, including inherited/export sinks. Keep
   unrelated service/audit logs. An exclusion stops routing/storage in that sink;
   it does not mean Google never processes the request or its metadata. Do not
   enable additional HTTP tracing/body logging for authentication endpoints.
6. Build/deploy only the `auth-service/` directory. It contains no credentials.
   Configure public HTTPS callback reachability: Cloud Run IAM invocation cannot
   protect the Google/browser callback. Token API calls still require the broker
   key and redemption requires PKCE proof. The runtime identity needs no Drive
   permissions. While obtaining the final URL, `PUBLIC_BASE_URL` may temporarily
   be `https://unconfigured.invalid`; do not start authorization yet.
7. Read the assigned HTTPS URL. Set `PUBLIC_BASE_URL` to that exact origin, without
   a trailing slash, and add its exact `/oauth/callback` URI to the Web client's
   authorized redirect list. Update the service configuration after approval.
   Check `/health` and confirm no secret values are returned.

## Device setup and first live trial

Installation into any vault/device is a separate approval checkpoint.

This build requires Obsidian **1.9.0 or later** for the external-browser target.
Small authentication records use
vault-specific device local storage, not `data.json`. This is not a promise of
encryption or OS Keychain protection. Large sync ledgers remain file-backed and
carry a device installation marker. Copied foreign ledgers are rejected before
sync starts.

On the original desktop, choose **Import this desktop's connection** to move legacy
credentials locally, after disconnecting any new local session. This preserves the
working folder and ledgers. Do not use import on a copied desktop vault. Untagged
legacy desktop ledgers are adopted on first load; their provenance cannot be
proven. Mobile refuses legacy or foreign plugin data. Do not copy desktop
`data.json` onto the iPhone.

On a fresh iPhone test vault, enter the service origin and broker access key under
**HTTPS authentication service** / **Service access key**, then save. Do not enter
the Web client secret in Obsidian. The service is used whenever configured,
including on desktop. Removing it restores desktop loopback sign-in and disconnects
the current local session.

Tap **Connect my account**, then **Open Google in browser**. Complete consent
in Safari, then tap **Return to
Obsidian** on the completion page. Keep the initiating vault selected. If another
vault opens, select the initiating vault and tap the button again. The callback
is accepted only for that device's pending transaction. Then choose the same
Drive folder as desktop, initially using disposable content.

Test denial, cancellation, wrong-vault return, cold launch, ten-minute expiry,
refresh after access-token expiry, revocation/reconnect and offline foreground
catch-up. Suspension is not a background synchronization guarantee. An interrupted
or lost successful code exchange requires starting sign-in again: the service is
stateless and Google codes are single-use. There is no completion polling or
token-recovery database in this implementation.

Disconnect forgets this device's token but does not revoke the Google grant.
Google Account permissions can revoke it. Removing the plugin folder alone does
not remove device local storage; use Disconnect and Remove service first.

References: [Cloud Run source deployment](https://docs.cloud.google.com/run/docs/deploying-source-code),
[managed HTTPS](https://docs.cloud.google.com/run/docs/triggering/https-request),
[Secret Manager integration](https://docs.cloud.google.com/run/docs/configuring/services/secrets),
[Web OAuth](https://developers.google.com/identity/protocols/oauth2/web-server),
[Google Web-client PKCE sample](https://github.com/googleapis/google-auth-library-nodejs/blob/main/samples/oauth2-codeVerifier.js),
[log routing and exclusions](https://docs.cloud.google.com/logging/docs/routing/overview).

Obsidian documents the external-browser target in its
[1.9.0 desktop release](https://obsidian.md/changelog/2025-05-21-desktop-v1.9.0/);
the [mobile release](https://obsidian.md/changelog/2025-05-21-mobile-v1.9.0/)
includes the desktop functionality. External browser launch and return succeeded in the live iPhone trial.

## Trial results and remaining validation

The user confirmed independent iPhone sign-in, folder creation visible on desktop,
two-way note edits, an offline edit surviving restart and reconnect, preservation
of both versions during an edit conflict, and a durable offline deletion surviving
restart and propagating after reconnect. These trials do not establish safety for
simultaneous writes. Wrong-vault return, cold-launch authentication, expiry,
revocation and refresh after token expiry still need explicit real-device trials;
local tests cover protocol expiry, replay, cold-start redemption and refresh.
