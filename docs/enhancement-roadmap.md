# Enhancement opportunities

Captured during the December 2026 repository audit. These are proposals, not
commitments or completed features. Reliability fixes take priority.

## 1. Incremental discovery and batched persistence

Use the Changes API for routine discovery instead of recursively listing the
entire selected folder on every polling cycle. Retain full reconciliation for
initial setup, recovery and occasional verification. Avoid rewriting unchanged
selection/index entries and batch related persistence writes.

Value: lower mobile battery use, fewer API calls and better large-vault behavior.
Measure request counts, disk writes and catch-up time on representative vaults;
verify missed events and expired cursors still recover safely.

## 2. Durable operations beyond uploads and deletions

Extend durable retry coverage to moves and uncertain create outcomes. Track Drive
identity, root identity and operation intent across restart. A timed-out create
may already have succeeded remotely; reconcile it before creating another file.
The audit fixes introduce a bounded rename journal; broader create recovery is
still future work.

Value: fewer duplicates after offline use, suspension and interrupted responses.
Verify lost responses, repeated retries, restart and root transitions.

## 3. Revision recovery inside Obsidian

List retained Drive versions, compare text and offer explicit restoration. Show
retention usage and provide an explicit policy for managing the documented
200-retained-revision limit. Do not silently discard recovery history.

Value: makes concurrent-write recovery practical and exposes retention exhaustion
before users encounter permanently pending uploads.

## 4. Fetch attachments referenced by opened notes

Optionally fetch missing embeds when a note opens. Support size limits, explicit
offline pinning and storage controls. Restrict resolution to the selected Drive
root and report ambiguous references rather than guessing.

Value: usable mobile notes without downloading the entire attachment library.
Verify relative links, renamed attachments, offline behavior and large files.

## 5. Three-way text merging

Keep an appropriate text baseline and merge non-overlapping changes automatically.
Retain conflict copies for overlapping edits and binary files. Define baseline
storage costs and cleanup rules before implementation.

Value: fewer manual conflicts during normal desktop/mobile editing.
Verify overlapping edits, deletions, line endings and simultaneous uploads.

## 6. Failure-interleaving and real-device validation

Expand tests for rename-during-upload, parent/child change ordering, reverted
retries, interrupted requests and restart recovery. Exercise the same behaviors
on desktop and iPhone, including suspension, reconnect and concurrent editing.

Value: confidence in lifecycle behavior that single-operation mocks cannot prove.
Keep provider-simulated results distinct from live Google Drive guarantees.
