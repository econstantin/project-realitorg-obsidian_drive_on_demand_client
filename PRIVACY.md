# Privacy Policy — Drive on Demand

_Last updated: 2026-12-17_

This policy explains what data the **Drive on Demand** Obsidian plugin processes, and why.
The plugin is published by **Real-IT.org (Loïc Bertrand)**, France.

## Summary

- The plugin runs **on your device** inside Obsidian.
- File contents travel directly between your device and Google. Direct desktop
  authentication also talks directly to Google. If you configure the optional
  personal HTTPS authentication service, that trusted service processes OAuth codes
  and tokens during sign-in and refresh. It does not receive vault file contents.
- No telemetry, no analytics, no advertising. We do **not** sell or share any data.

## Google user data the plugin accesses

The plugin requests `https://www.googleapis.com/auth/drive`, which permits broad
Drive access. Google has no OAuth scope that grants recursive access only to one
chosen folder, including future files created through other applications.

The plugin enforces the working-folder restriction itself: content transfers and
mutations check current ancestry and are refused outside that folder. The chosen
root cannot itself be edited, moved or trashed. Folder browsing and change tracking
can read metadata outside the root; content is not synchronized from those items.
An external move between ancestry validation and the following operation remains
an API-level race, since Drive provides no atomic folder-conditional operation.

The plugin retrieves account display name, email and stable Drive account ID for
account display and vault ownership checks. No Gmail or Contacts scope is requested.

The plugin uses this data **only** to provide that sync, on your device. It does not
transfer it to anyone, does not use it for advertising, and does not let humans read it.

Drive on Demand's use and transfer of information received from Google APIs adheres to the
[Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy),
including the Limited Use requirements.

## How sign-in works

Desktop sign-in uses Google's OAuth authorization code flow with PKCE in the
system browser. A temporary HTTP listener bound only to `127.0.0.1` receives the
callback on a system-assigned port. It validates state and closes on completion,
cancellation or timeout. Codes are exchanged directly with Google for tokens.
There is no remote service in this direct desktop flow.

Mobile requires an explicitly configured personal HTTPS authentication service,
using a separate Web OAuth client. The service holds its client secret and an
AES-GCM sealing key. It returns a short-lived encrypted ticket through an Obsidian
URI; Google tokens are delivered over HTTPS only after device-proof validation.
Refresh tokens are stored on-device but pass through this service during refresh.
The service implementation has no durable token database or application request
logging. Platform callback request logging must be excluded before live use, as
described in [the setup guide](docs/setup-cloud-run.md). The operator controls the
hosting and logging configuration. Live Google/iOS behavior remains unverified.

The incompatible per-file experiment's tokens and sync metadata are retired before
sync managers load. Notes and local metadata backups are preserved. Disconnecting
locally does not revoke the server-side grant; access can be revoked through
Google account permissions.

## What is stored on your device

In Obsidian's vault-specific device local storage (requires Obsidian 1.8.7):

- your Google **refresh token**, stored with reversible obfuscation (not encryption), and its verified permission scope, used to obtain short-lived access tokens;
- custom desktop OAuth credentials, when configured;
- personal service origin/access key and pending PKCE transactions;
- a random installation identifier used to reject another device's sync ledger.

These APIs do not establish an encryption or Keychain guarantee. Local storage
failures do not fall back to writing credentials into vault files.

In the plugin's data file (`data.json`), excluded from plugin Drive transfers:

- the Google Drive account identifier used to prevent mixing two accounts in one vault;
- your **selective-sync state** (which files and folders you chose to sync);
- a **mirror index** and a **cached copy of your Drive folder tree** (names, ids,
  revision ids), to work offline and avoid downloading twice.

Removing the plugin folder deletes file-backed state but does not remove device
local storage. Disconnect and remove the personal service configuration locally
before uninstalling. Google Account permissions can revoke the grant.

Legacy desktop credentials remain in the old file until explicitly imported with
**Import this desktop's connection**. Import moves them to local storage and removes
the file copies. Mobile never imports them. Untagged legacy desktop ledgers are
adopted on first load; tagged ledgers copied from another device are rejected.

Older sync metadata without an account identifier is kept in a local backup and is
not reused for synchronization. Local notes are preserved.

## Former sign-in service

Before version 1.11.0, sign-in went through a Real-IT.org service that exchanged and renewed
tokens, without ever receiving file contents. It is shut down; connections made through it
must be renewed once from the plugin settings.

## Your rights (GDPR)

Processing is based on your **consent** (you connect your account yourself). You can
**revoke access at any time** from your
[Google Account permissions](https://myaccount.google.com/permissions) and by removing the
plugin. For any request about data we might hold, contact us.

## Payments

No payment is processed today. If a paid plan is introduced, this policy will be updated
before any charge.

## Changes

The "Last updated" date reflects changes. The current version is always available at
<https://real-it.org/drive-on-demand>.

## Contact

**contact@real-it.org** (Real-IT.org)
