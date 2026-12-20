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
4. Open the Drive panel. The plugin checks Drive changes every 15 seconds by default;
   change **Drive polling interval** in settings to choose 10, 15, 30, 60, 120 or
   300 seconds without reloading. **Check and repair sync** runs a full check,
   including remote discovery and local files whose creation events were missed.

The plugin resumes the saved Changes cursor on startup, on ordinary polls, and
when Obsidian returns to the foreground. Startup also retries pending local work
and checks for edits missed while the app was closing. An unchanged poll, a
tracked content edit, an upload echo, or a change verified outside the working
folder does not trigger a full scan.
New notes and structural changes are checked in the affected folders. A folder
moved into the working folder is checked recursively so its existing files can
be found even when Drive reports only the folder move.

Full recursive discovery runs on the first sync for a working folder, when the
working folder changes, on **Check and repair sync**, and on the first check at
least one hour after the last completed inventory. That timestamp is saved with
the cursor, so restarting within the hour can use the change feed without walking
the folder tree.
Upgrades from versions that did not save the timestamp run one full inventory to
establish it. A rejected Changes cursor can also require a full scan. Cursor
recovery captures a fresh Drive reference before inventory and saves partial
progress separately from the verified cursor. Completed metadata batches and
folder listings survive restart. A failed full check retries unfinished folders;
changes since the saved recovery position invalidate affected completed listings
before they can be reused. Recovery replays changes again after discovery before
sweeping local-only files. HTTP, authentication, and connection failures stay visible and
retry with backoff. The plugin does not treat those failures as cursor resets.

Initial discovery validates each folder's complete listing, then downloads eligible
files before scanning the remaining folders. Notes can appear while the rest of a
large vault is still being discovered. **See activity** and the Drive panel show
the scan reason, folders and files found, and folders scanned/files checked on
separate lines.
The current folder or file appears in Activity. The totals grow as folder listings
arrive; these counts are not a fixed-total download percentage.
Overlapping discovery requests share the running scan. Completed downloads and
their sync baselines survive cancellation or restart. Full checks resume from
saved completed folders without replacing those copies; an interrupted directory
or metadata batch may be checked again. Ambiguous names block the
affected listing before its files are downloaded, while independent folders can
continue. An incomplete or ambiguous remote scan does not authorize the discovery
pass's final local-upload sweep. Content transfers still verify current ancestry.

Unresolved folders stay visible as issues and do not turn into a successful full
check. The journal is device-local, in the existing account-bound sync state,
and is cleared after successful recovery or working-folder cleanup. An expired
recovery cursor or incompatible journal requires a fresh baseline; downloaded
files and their safety checks remain intact.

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

## Mobile storage

On iOS and Android, automatic discovery downloads only `.md`, `.canvas` and `.base`
files, plus small Google document link notes. Other files remain visible in the
Drive panel without downloading their contents. Tap a file to download and open it,
or use **Make available offline** on a file or folder to download it explicitly.
Downloaded attachments continue syncing, and locally created files still upload.
Opening a note does not automatically fetch its missing attachments.

Desktop keeps downloading all file types automatically. This policy is selected
from the current device, so using mobile does not change desktop behavior.
**Check and repair sync** also respects the mobile policy.

Existing mobile files stay on the device until you choose to remove their copies.
Use **Settings → Drive on Demand → Mobile storage → Free local attachments** to
remove synced attachments in bulk, or **Free up local space** in a file's details.
Cleanup refuses files with local changes or pending transfers. On mobile, verified
synced copies are removed directly instead of moved into the vault trash, releasing
storage while preserving the Drive originals. Automatic scans do not download
freed attachments again; tap them to download again when needed. Copies already
in Obsidian's trash are not removed by this action.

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
- **Conflict protection**: observed conflicting edits produce a local conflict copy. Every uploaded file revision is also retained in Drive, so simultaneous plugin uploads remain recoverable through Drive's **Manage versions**. Duplicate names stop discovery with an error instead of selecting one identity.
- **Deletion protection**: remote deletions pause when local files or descendants have unsent edits. Queued local deletions compare the original content baseline and use a conditional per-file metadata update. Changed remote files are preserved and downloaded again. Folder containers remain on Drive, protecting children created during deletion.
- **Repair**: one tap checks every synced item against the drive and sets everything straight.
- **Google Docs, Sheets and Slides**: synced as link notes that open the native editor.
- **Working folder**: use one chosen Drive folder as the root of your vault, with recursive automatic discovery.
- **English and French**, following your Obsidian language.

Drive permits at most **200 retained revisions per file**, and those revisions use storage. At that limit an upload may fail and remain pending; review retained versions in Drive before retrying. Retaining revisions does not merge simultaneous edits or guarantee an immediate local conflict copy for a write that races another upload. The concurrency changes still require a live desktop/iPhone trial before using this fork as the main vault's only sync service.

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

Future work and evaluation criteria: [enhancement opportunities](docs/enhancement-roadmap.md).

## Build from source

```bash
npm install
npm run build   # main.js
npm test
```

## License

[GNU AGPL-3.0](LICENSE) © Real-IT.org. You may use, study and modify the code; any redistributed or derived version must be published under the same license, with its source. Versions up to 1.10.1 were released under MIT.

Support: this repository's issue tracker · <https://real-it.org/drive-on-demand>
