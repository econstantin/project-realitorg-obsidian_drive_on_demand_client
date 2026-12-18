# Sync reliability fixes

Based on fork main `fd0a078`, including the merged mobile authentication work.
This branch changes only sync reliability and its documentation/tests.

- [x] Preserve simultaneous plugin uploads. Every text/binary create and update
  requests `keepRevisionForever=true` in the upload itself. Two independent clients
  reading the same predecessor retain both uploaded revisions. This is an explicit
  preservation protocol, not an atomic compare-and-swap or automatic merge.
  Recovery for an otherwise unobserved race uses Drive's Manage versions. The
  200-retained-revisions limit is documented; failures leave uploads pending.
- [x] Detect duplicate identities before materialization. Recursive discovery,
  folder synchronization and tree mirroring reject multiple IDs at one effective
  local path, including normalized/case aliases and native-document link paths.
  Creation refuses ambiguous siblings. Concurrent creation tests use independent
  indexes and clients; both Drive IDs survive and discovery reports the collision.
  Resolve duplicates by renaming them in Drive before retrying discovery.
- [x] Preserve local edits against remote deletion. Deletion checks pending push
  timers, active transfers, on-disk text/binary baselines and descendants (including
  untracked local files). Conflicts remain tracked and visible in pending changes
  across restart instead of being silently forgotten or automatically recreated.
  Save edited content elsewhere or resolve the deletion before retrying.
- [x] Guard queued local deletes against remote edits. Tombstones capture baseline
  revisions/checksums and durable per-file progress. Changed/unknown baselines cancel
  the deletion, report a conflict and permit remote rediscovery. The Drive v2 file
  resource supplies the ETag for an `If-Match` metadata PATCH; a 412 preserves the
  file. Missing or weak ETags fail closed. Folder deletions process captured files
  individually and retain remote containers, so newly created descendants cannot
  be recursively trashed. Empty folders may consequently reappear locally.

Removal validation captures local changes and descendant membership, then rechecks
both after disk reads and immediately before the vault adapter's trash call.
Shared path locks cover removal through untracking. Queued remote deletions prefer
the captured revision over a potentially stale text checksum, with checksum-only
fallback for older baselines. Success and conflict cancellation share one durable
cleanup path.

## Reliability verification, 2026-12-17

Local tests cover independent-client interleaving for text/binary writes and file/
folder creation, deletion baselines across restart, a conditional-delete rejection,
partial folder-delete retries, and local debounce/restart/binary deletion conflicts.
Verification on the current main baseline: 641 plugin tests and 7 inherited
authentication-service tests passed, plus type-check and production build.
Lint passed with eight existing warnings.
The tests simulate provider behavior; they do not establish live server guarantees.
A real desktop/iPhone concurrency trial, including v2 conditional metadata deletion,
is still required. No device installation or deployment was performed by this fix.

Primary API references:

- [files.update and keepRevisionForever](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update)
- [Revision retention, storage and the 200-version limit](https://developers.google.com/workspace/drive/api/guides/manage-revisions)
- [Drive v2 File resource and ETag](https://developers.google.com/workspace/drive/api/reference/rest/v2/files)

