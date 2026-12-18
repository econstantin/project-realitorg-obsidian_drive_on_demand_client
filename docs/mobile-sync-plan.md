# Desktop and iOS folder sync plan

Design checkpoint, 2026-12-17. Based on fork main `f899e35`. The authentication broker is
implemented and has passed a live iPhone sign-in trial; see [setup and validation](setup-cloud-run.md). The sync
findings below are not fixed by this authentication work.
See [authentication research](mobile-auth-research.md) for current primary sources.

## Authentication decision

Direct Google OAuth inside the stock Obsidian iOS community plugin has no verified
supported return mechanism. An iOS client alone is insufficient. Preserve desktop
loopback, PKCE, state validation and account binding. Mobile requires explicit
HTTPS service configuration.

The selected design is a self-hosted HTTPS service with its
own Web OAuth client. It is not an iOS client or the existing Desktop client.

1. The plugin creates a cryptographically random transaction and separate device
   proof, persisted locally with an expiry so browser switching can survive restart.
2. The service binds that transaction to a fixed deployment callback, validates
   OAuth state and starts Google consent in the external browser with the `drive`
   scope. No arbitrary return URLs are accepted.
3. Google returns to the registered HTTPS callback. The service seals the code in
   an opaque encrypted ticket; no tokens are stored. On redemption it exchanges
   the code using confidential client credentials and device PKCE proof.
4. A completion page offers a user-initiated `obsidian://` return containing only
   an opaque receipt. The initiating vault redeems over HTTPS with its separate
   device proof. The stateless implementation requires tapping the return button;
   completion polling is not implemented.
5. Verify required scope and stable Google account identity before committing the
   connection through the existing cancellation-safe transaction. Wrong vaults,
   expired receipts, replay and cancelled transactions cannot commit a connection.
6. Persist refresh tokens only on the initiating device. Subsequent refreshes still
   pass through the service because the Web client secret must remain server-side.
   The service sees tokens transiently. It is therefore a continuing trust and
   availability dependency, even without durable token storage.

The prototype uses sealed state/tickets and a personal service access key. Google
code single use prevents replay; lost exchange responses require new consent.
Local tests and bounded independent review cover the implementation. Live Google
consent and return to Obsidian succeeded on an iPhone; see the setup walkthrough
for the remaining real-device validation.

Unavoidable setup: controlled HTTPS hosting (Cloud Run supplies HTTPS), a Web OAuth client
with an exact HTTPS callback, Drive API and consent configuration, and server-side
secret configuration. Google account policies still apply. Broader distribution
may require restricted-scope verification. Deployment and iPhone installation were separately approved for a personal trial.
This document does not authorize further cloud changes or installations.

If intermediary token processing is unacceptable, this service does not satisfy
the requirement. A native companion or Obsidian host support would need separate
investigation. Do not substitute copied desktop credentials or manual callbacks.

## Device state and shared identity

Tokens, client/service configuration and pending PKCE transactions now use
Obsidian vault-specific device local storage. The minimum Obsidian version is
1.9.0 (storage APIs were introduced in 1.8.7; external-browser targeting in 1.9.0).
This is not an encryption guarantee. Operational state stays in `data.json`
to avoid putting large mirrors/ledgers into bounded browser storage. A device
installation marker rejects copied foreign ledgers before managers start. Plugin
data remains excluded from Drive content and settings transfers.

Desktop legacy credentials require an explicit same-device import with rollback;
background refresh is blocked until the move completes. Untagged legacy desktop
ledgers are adopted on first load because their provenance cannot be proven.
Mobile refuses untagged legacy and foreign data, and must start independently.

The shared identity should remain the selected Drive root ID and each item's Drive
ID. Paths are local projections, not globally unique identities: Google Drive can
hold several IDs with the same parent/name. Each device needs its own content
baseline, cursor, outbox and retry records. Do not synchronize those through Drive.

## Review findings and completion criteria

These are code-review findings, not reproduced failures in this checkpoint.

- [ ] Prevent silent simultaneous-write loss. `PushManager.flushNow` and
  `flushBinary` check a revision before an unconditional upload; another device can
  write between them. Investigate primary Drive API evidence for atomic write
  preconditions or choose an explicit preservation protocol. Rechecking alone does
  not close the race. Verify with two clients interleaving reads and writes.
- [ ] Handle duplicate identities. `CreateManager.childId` followed by creation is
  serialized only locally. Concurrent file or folder creation can produce distinct
  Drive IDs at one relative path. Detect ambiguity, preserve both contents and
  report it; never silently select the first match. Verify same-path creation and
  nested-folder races with independent client state.
- [ ] Preserve edits against remote deletion. `main.ts` passes only outbox entries
  to `RemoteChangeSync.hasPendingPush`, missing debounce edits and baseline-dirty
  content. `applyRemovals` trashes unprotected paths and untracks them. Check dirty
  files and descendants before removal, preserving edits with an explicit conflict
  outcome. Verify debounce, restart, binary and folder cases.
- [ ] Resolve remote-edit versus queued local-delete conflicts. `LocalDeleteRelay`
  retries durable IDs without recording/checking a content baseline. A newer edit
  on another device can be trashed. Preserve durable approval/retry behavior while
  detecting intervening edits, including descendants of deleted folders.
- [x] Implement and locally test device-local authentication persistence, guarded
  desktop migration and rejection of foreign/mobile legacy operational state.
  Real-device persistence behavior remains part of the live validation below.
- [ ] Validate selected authentication on a real iPhone after explicit installation
  authorization: Safari, cold launch, wrong active vault, suspension, expiry,
  cancellation, replay, refresh, reconnect and revoked access.
- [ ] Exercise foreground catch-up after offline operation on both devices:
  discovery, nested creation, edits, renames, conflicts and durable deletion retries.
  Suspension may interrupt a request; do not claim background sync guarantees.

Each behavior fix should have a bounded regression test and retain the merged
security and offline-recovery coverage. Run the full suite, type-check, lint and
build after the chosen implementation. A successful single-device desktop trial
does not verify simultaneous desktop/iOS safety.
