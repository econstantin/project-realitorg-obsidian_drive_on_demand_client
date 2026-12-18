# Drive on Demand

**Automatic two-way sync between an Obsidian vault and one Google Drive folder.**

Choose a working folder once. New files and subfolders added through Drive appear
in Obsidian, and new vault files are uploaded at the corresponding relative path.
The vault's configuration and plugin credentials remain excluded from normal sync.

## Get started

1. Install and enable the custom build in a test vault.
2. In **Settings → Drive on Demand → Connect my account**, sign in with Google
   and approve Drive access. The desktop callback returns automatically; no link
   copying or per-file approval is needed.
3. Choose a **working folder** in the plugin's folder picker. Use a disposable
   folder for the first trial. No content transfers occur until a folder is chosen.
4. Open the Drive panel. Discovery of the chosen folder is recursive, runs on
   startup/reconnect and periodically (every 15 seconds by default). Change **Drive polling interval**
   in settings to choose 10, 15, 30, 60, 120 or 300 seconds without reloading. **Sync now** also
   discovers remote additions and local files whose creation events were missed.

The entire vault maps to that working folder, so new local notes (including notes
at the vault root) upload automatically after it is chosen. Do not use a vault
containing unrelated private notes. Existing local path collisions are preserved
and reported instead of being silently adopted or overwritten.

**Permission boundary:** Google grants the `drive` OAuth scope, which is broader
than one folder. Google does not offer a recursive chosen-folder scope. The plugin
checks current ancestry before content transfers and mutations, and refuses
operations outside the chosen root or mutations of the root itself. The picker
and change tracking read metadata outside that folder as needed. Google cannot
atomically combine an ancestry check with a later file operation, so another
client moving an item between those requests remains an API-level race.

No individual authorization is required for new files created through Drive or
other applications inside the chosen folder. The earlier per-file experiment is
not used by this build. Direct sign-in requires Obsidian desktop. iOS sign-in uses a personal Cloud Run authentication service and has passed
a live iPhone trial. See [Cloud Run setup](docs/setup-cloud-run.md).
This build requires Obsidian 1.9.0 or later. Desktop upgrades offer an explicit
local credential import; do not copy plugin `data.json` between devices.

## Status marks

| Mark | Meaning |
|---|---|
| ☁ cloud | On the drive only |
| ✓ check | Synced on this device |
| ✓ dashed | Partly synced folder |
| ↑ arrow | On this device only; tap ↑ to upload it |

## What it does

- **Two-way sync**: edits, new files, renames, moves and deletions follow in both directions, PDFs and images included.
- **Works offline**: changes made without a connection are sent when you are back online.
- **Never loses data**: deletions go to a trash (Drive's or the vault's). If a file changed on both sides, the drive version is kept aside, and you choose which to keep from the conflicts screen.
- **Repair**: one tap checks every synced item against the drive and sets everything straight.
- **Google Docs, Sheets and Slides**: synced as link notes that open the native editor.
- **Working folder**: use one chosen Drive folder as the root of your vault, with recursive automatic discovery.
- **English and French**, following your Obsidian language.

## Network use and privacy

File transfers go directly to Google. Authentication has two paths:

- **Google sign-in** (`accounts.google.com`, `oauth2.googleapis.com`), to connect your account and renew your access. Sign-in happens on your device: Google returns to a temporary listener bound to `127.0.0.1` on a system-assigned port. The listener verifies the request and closes after the callback, cancellation, or timeout.
- **Google Drive API** (`googleapis.com`), to list, download and upload the files you choose.
- **Personal HTTPS authentication service**, only when configured: handles OAuth
  code exchange and refresh for mobile, using its server-side Web client secret.
  The service transiently processes tokens; files are not sent to it.

Direct desktop authentication needs no service. The optional mobile flow depends
on the service you configure. No telemetry, no ads. Details: [Privacy policy](PRIVACY.md).

Connections made before 1.11.0 used a sign-in server that is now shut down: reconnect once from the settings.

**Account**: a Google account is required.

Each vault is linked to one Google account. Disconnecting does not change that owner;
use the original account to reconnect, or a separate vault for another account.
When upgrading from a version that did not record the account owner, local notes are
kept and the old sync metadata is backed up locally. Reconnect and choose the working folder to sync.

**Upgrading from the per-file experiment:** incompatible tokens and virtual-root
sync metadata are retired before sync starts; recovery metadata and local notes
are preserved. Reconnect and choose a working folder. The vault remains tied to
its original Google account.

A Google block can persist even with the correct callback. See
[connection troubleshooting](docs/setup-byo.md#troubleshoot-a-google-block).

**Advanced**: connect your own Google Cloud project: [docs/setup-byo.md](docs/setup-byo.md).

## Build from source

```bash
npm install
npm run build   # main.js
npm test
```

## License

[GNU AGPL-3.0](LICENSE) © Real-IT.org. You may use, study and modify the code; any redistributed or derived version must be published under the same license, with its source. Versions up to 1.10.1 were released under MIT.

Support: this repository's issue tracker · <https://real-it.org/drive-on-demand>
