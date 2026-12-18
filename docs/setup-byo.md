# Google connection setup and troubleshooting

Both the built-in and custom-client modes use the `drive` scope for automatic
two-way folder sync. Google grants broader access; the plugin checks that file
content and mutations stay within the working folder you choose. No per-file
selection is required. Google Picker API is not used by this build.

## Troubleshoot a Google block

"This app is blocked" is a refusal, not the optional "Google hasn't verified this
app" warning. The plugin's callback cannot remove a block that occurs before
Google returns an authorization code. Do not disable account protections.

1. Confirm whether your personal account is enrolled in **Advanced Protection**:
   <https://myaccount.google.com/advanced-protection>. Keep the setting unchanged.
   Advanced Protection restricts unverified third-party access to Drive.
2. If the account is not enrolled, the original developer's shared OAuth client
   may be restricted, rejected or at its unverified-user cap. The browser's generic
   message does not establish which. Resolving the shared client requires its owner
   to inspect the Google Cloud project and complete applicable verification.
3. A personal OAuth project is an alternative for your own trial. It does not
   override Google account policies and is not necessary when the shared client
   is working. Follow the setup below if you choose that route.

## Use your own Google OAuth client

1. Create a new project at <https://console.cloud.google.com/> using the Google
   account you intend to connect.
2. Enable **Google Drive API**.
3. Configure **Google Auth Platform** branding and audience. For a new project used
   only by its creator, choose **Personal** if available. Otherwise use **External**
   in **Testing** and add your account as a test user. Testing authorizations can
   expire after seven days. Do not publish merely to bypass a block.
4. In **Data Access**, declare `https://www.googleapis.com/auth/drive`.
5. Create an OAuth client of type **Desktop app**. It accepts the loopback redirect;
   do not substitute a Web client. Save its client ID and secret locally.
6. In Obsidian desktop → **Settings → Drive on Demand**, choose custom credentials,
   enter the client ID and secret there, and save. Never paste credentials, codes
   or callback links into chat or an issue.
7. Choose **Connect my account**, approve Drive access and return automatically.
   Then choose the working folder in Obsidian. Use a disposable folder and empty
   test vault first; all new notes inside that vault will sync to it.

New credentials and refresh tokens are stored in vault-specific device local
storage with reversible obfuscation, not encryption. Upgrading desktop installations
can explicitly import their old credentials; mobile cannot import desktop state.
For iOS, use the separate [personal Cloud Run service](setup-cloud-run.md), rather
than entering desktop or Web client credentials on mobile. Each vault remains bound to one account.
If you installed the per-file experiment, reconnect after this upgrade; notes are
preserved and the old sync metadata is archived locally.

References: [desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app),
[Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth),
[Google audience modes](https://support.google.com/cloud/answer/15549945?hl=en),
[Advanced Protection](https://support.google.com/accounts/answer/7539956).
