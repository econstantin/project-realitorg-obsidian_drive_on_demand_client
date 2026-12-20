# Sync reliability fixes

## Resumable full checks

Full checks and cursor recovery save a versioned journal under the existing
`scheduler` namespace. It records the working-root identity, captured reference,
replay position, pending feed events, metadata progress and completed directory
receipts. Existing account and device binding apply to this state. It is not
vault content and must not be copied between devices.

The canonical change cursor and inventory timestamp do not certify an incomplete
baseline. Before reusing a receipt, recovery reads the journal's change feed and
durably saves both invalidations and pending events with the next position.
Events containing partial metadata also invalidate the parent resolved by live
planning. Changed/moved folders invalidate their saved subtrees. Unfinished or
failed folders are listed afresh, including all pages and existing ancestry,
identity and name checks. Cached receipts never authorize a content transfer.
Reuse also checks current device identities, materialization and pending deletes
at consumption time. A mismatch requests a fresh listing and the normal guarded
transfer path, rather than hiding a missing copy or local collision.
Independent completed directories can be reused while a problematic directory
remains blocked. Receipts keep only the metadata needed to rebuild the traversal
and verify tracked items, rather than duplicated child paths or file contents.

Cursor recovery saves metadata every 25 items and flushes the last batch on a
transport failure. Cancellation can replay the current small metadata batch.
Successful tracked-file verifications are also checkpointed in batches, with
later change-feed events invalidating those results. Removals remain grouped for
the existing mass-removal and dirty-content checks. Pending feed changes use the same partial-event, orphan,
deletion and retry handling as ordinary polling. An inventory resumed after
restart retains its original tracked-item verification set.
An item's prior retry record is retired durably before its successful verification
is checkpointed. If an older journal contains both, the retry record takes
precedence, so an interrupted cleanup cannot block recovery indefinitely.

After discovery, resumed recovery catches up once more before the local-file
sweep. A normal uninterrupted scheduled/manual inventory retains its existing
polling cadence from the captured feed position. Neither path infers deletion
from a missing listing entry. Failed cursor writes keep the journal available;
expired recovery positions require a fresh baseline. Working-folder cleanup
drains admitted work, clears the journal and invalidates verification before
removing old mappings.

Ownership stays with the existing serialized `RemoteChangeSync` and shared
`IncrementalRootScan`; `FolderRootSync` owns discovery. Subscribers receive live
progress and requests, joining callers retain their cancellation scope, and
owner cancellation retains already-saved receipts. Recovery joins are admitted
before discovery too, including when a previous
verified baseline exists. Regression tests simulate
provider calls and durable storage, including full-modal/sidebar late joins.
They do not replace a live desktop/iPhone validation.

## Earlier reliability work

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

