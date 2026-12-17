# Privacy Policy — Drive on Demand

_Last updated: 2026-12-17_

This policy explains what data the **Drive on Demand** Obsidian plugin processes, and why.
The plugin is published by **Real-IT.org (Loïc Bertrand)**, France.

## Summary

- The plugin runs **on your device** inside Obsidian.
- **Everything happens between your device and Google.** Your notes, your files and
  your Google tokens are **never sent to a server of ours.**
- No telemetry, no analytics, no advertising. We do **not** sell or share any data.

## Google user data the plugin accesses

The plugin requests the Google Drive scope `https://www.googleapis.com/auth/drive`.
It needs it to show your whole Drive in an explorer panel and to download, upload,
rename, move and delete the files **you choose to sync** with your vault.

The plugin uses this data **only** to provide that sync, on your device. It does not
transfer it to anyone, does not use it for advertising, and does not let humans read it.

Drive on Demand's use and transfer of information received from Google APIs adheres to the
[Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy),
including the Limited Use requirements.

## How sign-in works

Sign-in uses Google OAuth with PKCE, on your device. After you allow access, Google sends
your browser to a local address (`http://127.0.0.1…`); you paste that address into the
plugin, which exchanges it with Google directly for tokens. No server of ours is involved.

## What is stored on your device

In the plugin's data file (`data.json`), on your device only:

- your Google **refresh token**, used to obtain short-lived access tokens;
- the Google Drive account identifier used to prevent mixing two accounts in one vault;
- your **selective-sync state** (which files and folders you chose to sync);
- a **mirror index** and a **cached copy of your Drive folder tree** (names, ids,
  revision ids), to work offline and avoid downloading twice.

Removing the plugin and its folder deletes this data.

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
