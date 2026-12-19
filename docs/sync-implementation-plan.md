# Drive sync implementation plan

Baseline reviewed on 2026-12-19, fork `origin/main` at `d1d2f84`, version 1.12.14. This is a proposed sequence of changes and acceptance criteria.

## Local implementation status, 2026-12-19

- Step 1 automated validation is complete. Added checkpoint and deferred-save failure tests for same-session retry and restart. Existing discovery, deletion, root-switch, recovery, cancellation and Activity/sidebar suites pass. Live desktop/iPhone acceptance remains pending.
- Step 2 is implemented on `codex/change-feed-metadata`, based on fork main because it depends on the fork's incremental coordinator. Changes responses carry revision IDs and checksums. The pull compares a matching revision inside its path lock, after file-identity, selection, hydration and pending-upload checks. Changed or missing markers, deferred items and cursor recovery retain fresh metadata reads. Rename/path validation and transfer authorization retain their existing boundaries.
- Content revision IDs and checksums supply the comparisons needed for this optimization.
- Added 21 tests, covering failed saves, stale/partial markers, pending upload retries, concurrent baseline changes, identity mismatches, hydration state, same-content binary revisions and rename safety. The nested-note echo request assertion failed with five requests before implementation and passes with one afterward.
- Final verification passed 852 tests, both optional benchmark tests, type-check and production build. Lint passed with nine existing warnings. The full suite ran with local socket access for the authentication test servers.
- The benchmark used the documented 15 ms simulated request latency. Clean polls and upload echoes use one Changes request and zero metadata, listing, media or persistence operations. Changed-content and structural discovery workloads retain their request counts. See the [performance results](sync-performance.md).

The remaining delivery steps and live-device checks below remain planned work.

## Decision and current implementation

Use change-feed polling for ordinary remote synchronization and retain full reconciliation as a recovery mechanism. Latest main already implements this architecture. The next step is validating and hardening it. The earlier research note's recurring-crawl finding described an older checkout.

- `SyncScheduler` handles pending renames/deletes, queued uploads and open-note refreshes on its five-second tick. At the selected Drive polling interval, 15 seconds by default, it calls `IncrementalRootScan`. Foreground resume forces that check and recovers missed local edits. [Scheduler](../src/panel/sync-scheduler.ts) · [Plugin wiring](../src/main.ts)
- `IncrementalRootScan` owns one shared scan, coordinates discovery, retains errors during backoff and runs a local-only creation sweep after a successful remote pass. Full reconciliation is due after one hour since the last completed inventory. Its timestamp is restored across restart. [Coordinator](../src/panel/incremental-root-scan.ts)
- `RemoteChangeSync` reads all change pages, coalesces by Drive ID, applies tracked changes and plans affected-folder discovery. Cursor recovery obtains a reference before inventory and replays from it afterward. It persists the cursor, root, verification timestamp and deferred items. [Remote changes](../src/panel/remote-change-sync.ts)
- `FolderRootSync` validates complete sibling listings, checks projected paths and live ancestry, discovers selected subtrees and preserves download policies. Full discovery remains available for initial setup, a root switch, manual repair, missing or rejected cursors, overdue verification and unresolved structural uncertainty. [Discovery](../src/panel/folder-root-sync.ts) · [Current behavior](../README.md)

The remaining local creation sweep walks the local vault on every successful Drive check. Measure its CPU and adapter cost separately from remote listing cost. Keep it initially because it recovers missed creation events. Keep hourly reconciliation initially as well. Frequency changes should follow device measurements and recovery validation.

## Behaviors every change must preserve

| Behavior | Implementation constraint |
| --- | --- |
| Every eligible note is discovered | New files in partial folders, direct-root additions and existing descendants of a moved-in folder must enter targeted discovery, including when only a folder event arrives. Coalesce overlapping targets without losing recursive descendants. |
| Device download policy | Preserve desktop and mobile defaults, on-demand attachments, pinned files, Google-native link notes, ignored paths and full/partial folder indicators. Discovering an attachment does not itself require downloading its bytes. |
| Stable remote identity | Drive ID and account/root identity anchor each item. Reject duplicate effective paths, case/Unicode aliases, native-link collisions, unsafe names and ambiguous ancestry before materialization. |
| Offline recovery | Keep pending uploads, renames, deletion baselines and remote failures durable. Retry failure after restart without duplicating successful writes or suppressing unsent local edits. |
| Safe deletion and eviction | Preserve pending transfers and dirty/untracked descendants, mass-removal review, conditional per-file remote deletion and verified Drive originals during cache eviction. Listing absence alone cannot authorize deletion. |
| Transfer and path safety | Refresh live ancestry and expected path at the existing transfer/application boundaries. Drain admitted requests during root changes. A cached catalog or feed marker cannot authorize content access. |
| Crash recovery | Do not save a cursor beyond structural work that has failed. A deterministic per-item failure can advance only with durable deferred work. Save hydration intent and baselines in their required order, and preserve downloaded bytes when checkpointing fails. |
| Conflict preservation | Keep shared path locks, baseline comparisons, local conflict copies and retained upload revisions. Preserve the documented 200-retained-revision limit and simultaneous-upload recovery limitations. |
| Account/device isolation | Keep account binding and credentials/operational state device-local. A root or account transition must prevent old work from mutating the new mapping. |
| Visible progress | Activity and sidebar reflect the current shared operation, outstanding requests, retries and remaining work. Report success only after the required remote check and durable work complete. |

These constraints follow the [agent guidance](../AGENTS.md), [reliability design](sync-reliability.md), and the normal [plugin entry points](../src/main.ts).

## Delivery sequence

### 1. Validate the existing incremental implementation

Start with the existing provider fixture and coordinator entry points. Reuse the assertions already present. Add tests only for uncovered transitions, identified by inspecting each test body and durable-state assertions.

| Scenario | Existing coverage to preserve | Acceptance criterion |
| --- | --- | --- |
| Clean poll and restart within the hour | `change-inventory.test.ts`, `incremental-root-scan.test.ts` | With no queued work, no open-note refresh and no overdue inventory, a fixture poll makes one Changes request, zero folder listings, zero media requests and zero saves for an unchanged token. A new opaque cursor can require a save. |
| Tracked content edit and upload echo | `change-inventory.test.ts`, `pull-manager.test.ts` | Refresh the affected item, avoid folder listings, avoid rewriting unchanged content, preserve offline edits and defer behind local pending uploads. |
| Root addition, partial-folder addition, nested folder move-in | `remote-change-sync.test.ts`, `change-inventory.test.ts` | List affected siblings and needed descendants, preserve on-demand attachments and leave unrelated branches unlisted. |
| Renames and moves across pages | `remote-change-sync.test.ts`, `discovery-integration.test.ts` | Coalesce events, apply parent changes before descendants, recompute paths after moves and handle incomplete event metadata with live reads. |
| Bootstrap, upgrade, cursor recovery | `change-inventory.test.ts` | Capture the pre-inventory reference, discover files created after a parent listing, retain a usable reference across interruption and rebuild legacy/unbound state once. Recovery failure keeps the prior checkpoint. |
| Discovery or save failure | `change-inventory.test.ts`, `folder-root-sync.test.ts` | Partial listing, collision, failed hydration checkpoint and failed cursor save remain retryable after restart. Structural failure cannot become a successful checkpoint. |
| Removal and missed events | `remote-change-sync.test.ts`, `change-inventory.test.ts` | Preserve dirty content and review requirements. Hourly reconciliation repairs missed rename/removal observations, including unindexed ancestors. Reappearing items survive delayed removal. |
| Transport failures and suspension | `incremental-root-scan.test.ts`, `main.test.ts` | Failed feed reads remain visible and back off without starting a crawl or local-create sweep. Foreground resume/reconnect recover missed local edits and finish pending work. |

For checkpoint coverage, inject failure before/after the index save, deferred-item save, reference promotion and final cursor save. Assert both current-session retry and a freshly loaded plugin, including item IDs, bytes, baselines, pending records and cursor. A successful assertion against an in-memory index alone is insufficient.

Lifecycle review must identify ownership before changing retry, progress or cancellation. `IncrementalRootScan` owns its run and token. Scheduled startup and manual repair can subscribe to that run. Discovery has its own owner token and observer/listener distinction. `RemoteChangeSync` serializes mutations and owns durable checkpoints. The scheduler admits work and root switching drains it. Exercise these through `main.ts` wiring as well as the coordinator.

Preserve the transition matrix in `startup-recovery.test.ts` and `main.test.ts`. Join before, during and after discovery, with and without an Activity subscriber. Compare late subscribers with the current phase, counters, remaining work and outstanding request. Cancel the owner and a joining caller separately. Cover failure followed by reconnect, root switching, restart and terminal success/failure. Hold requests pending while asserting both Activity and sidebar.

Completion requires the normal checks, performance assertions below and a disposable desktop/iPhone trial. Keep the current hourly interval while collecting those results.

### 2. Reuse content metadata from the change feed

Change `DriveClient.listChanges` and its mapped change representation to include optional `headRevisionId`, `md5Checksum` and `version`. Propagate them through `RemoteChangeSync`. Use them to identify an unchanged content baseline before scheduling a pull. A rename/move must still update its projection, and deferred items must still retry even when their content marker matches.

Initially keep `PullManager`'s fresh metadata read for actual changed/unknown content. This makes the first optimization narrow. A later optimization can pass a revision hint into the pull path only with byte/revision verification. If a download races a new Drive revision, retry or reconcile before recording the baseline. Never record a pre-download revision against bytes from an unverified later revision.

Test optional/missing fields, metadata-only changes, an identical-content upload echo, stale hints, revision change during transfer, partial events, same-content/different-revision blobs, local pending work and rename plus content change. Existing entries without new fields must retain the current behavior. Assert fewer revision reads for unchanged content while preserving required ancestry checks. [File metadata](https://developers.google.com/workspace/drive/api/reference/rest/v3/files) · [Change semantics](https://developers.google.com/workspace/drive/api/guides/about-changes)

### 3. Make remote creation recoverable by ID

Extend device-local pending operations with a durable create record containing account/root identity, local path, parent Drive ID, generated Drive ID, MIME type and the content fingerprint of the attempted upload. `CreateManager` should save the record before sending `files.create`. Extend the Drive client create methods to accept the generated ID. Reuse the pending ID after a lost response or crash. On `409`, read that ID and reconcile its parent, name, type and content against the intent before finalizing tracking. Account for local edits made while the create was in flight by leaving the newer edit pending.

Retain duplicate-path checks. Two independent devices can generate different IDs for the same name, so collision handling remains necessary. Persist new state compatibly and remove a pending create only after its index/baseline checkpoint is durable. If a remote item has changed independently, preserve it and surface the conflict.

Test lost responses after provider success, crash between remote success and index save, generated-ID allocation failure, index-save failure, duplicate retries, local edit/rename/delete during the request, root/account switch and two-device same-name creation. Assert exactly one remote ID for retries of the same operation. Use the existing provider fixture and create-manager tests. [Pre-generated IDs and supported item types](https://developers.google.com/workspace/drive/api/guides/create-file)

### 4. Classify failures and coordinate retries

Build on the coordinator's existing 30-second to five-minute backoff. Parse Drive error reasons and retain HTTP status so rate-limit `403`, `429` and transient `5xx` can use capped exponential backoff with jitter. Preserve explicit Retry and visible deferred state. Refresh authentication through the existing token flow and surface persistent permission/storage failures for user action. Avoid multiplying independent HTTP retries with coordinator retries.

For reads, bounded request retry is reasonable. For writes with an uncertain outcome, reconcile the generated ID or existing item's revision/content before retrying. A media update can create another retained revision, so retry decisions need operation context. If response headers are needed for timing or resumable uploads, extend `HttpResponse` and its Obsidian adapter without logging credentials or session URLs.

Use fake clocks and controlled randomness to test retry eligibility, jitter bounds, cancellation during waiting, retry limits, manual Retry, foreground resume, root change and restart. Assert that backoff causes no fallback full crawl and does not strand unrelated durable local work. [Drive errors](https://developers.google.com/workspace/drive/api/guides/handle-errors) · [Backoff guidance](https://developers.google.com/workspace/drive/api/guides/quotas)

### 5. Add resumable attachment transfers

After retry identity is established, use resumable uploads for large attachments and interrupted mobile transfers. Persist the pending operation's Drive ID, session reference and immutable local content fingerprint. Probe the server's received range before resuming. If the local file changed or the session expired, reconcile the prior attempt and start a new snapshot as needed.

For downloads, first verify Obsidian adapter capabilities on desktop and iOS. Stage content in device-local temporary storage where supported, verify the expected bytes/version, then replace the destination through the supported vault path. Range resumption requires verifying that the remote content version stayed consistent. Keep existing small-note transfers simple.

Test interruption, accepted-but-unacknowledged chunks, `308` range responses, expired sessions, app suspension/restart, changed local snapshots, changed remote revisions, low storage, checksum mismatch, root switching and cancellation. Assert that partial content never becomes a hydrated/complete file and that progress survives the supported recovery path. Measure peak memory on iPhone. [Resumable uploads](https://developers.google.com/workspace/drive/api/guides/manage-uploads) · [Ranged downloads](https://developers.google.com/workspace/drive/api/guides/manage-downloads)

### 6. Revisit reconciliation frequency and local scanning after measurement

Measure local sweep time before adding a queue or changing its schedule. If the local walk is material, collect local creation events durably and process those paths during ordinary checks, while retaining startup/foreground/manual and occasional full local sweeps for missed events. Preserve upload ordering behind successful remote discovery and pending-deletion guards.

Test missed events while Obsidian is closed, missed events while it is active, offline subtree creation, missed-event rename, existing same-name remote content and interruption after a remote checkpoint but before the local sweep finishes. Choose cadence from measurements and the acceptable discovery delay.

Keep Shared Drive support, webhooks and bulk multi-parent queries as separate, requirement-driven work. Shared Drives need their own feed identity and supported request parameters. Webhooks add a backend and channel renewal. For this local plugin, foreground polling already fits the execution model. [Shared Drive changes](https://developers.google.com/workspace/drive/api/guides/about-changes) · [Push notifications](https://developers.google.com/workspace/drive/api/guides/push)

## Performance and release acceptance

Use `src/test-support/discovery-fixture.ts` and `discovery-benchmark.test.ts` to count Changes requests, folder listings, metadata reads, media requests, durable saves and serialized bytes. Record local sweep time separately when evaluating step 6. Include outstanding work and completion after restart in each workload.

- Clean poll and warm restart retain the one-feed-request fixture behavior described above.
- A tracked edit causes zero folder listings. A nested addition or moved-in subtree lists only the affected branches. Increasing the number of unrelated folders must not increase those listing counts.
- Transient feed failure creates no inventory or media requests during backoff. A failing structural listing keeps its cursor replayable.
- Initial setup still delivers the first validated nested note promptly and uses bounded concurrent reads. Performance changes retain current live ancestry and post-download path validation.
- Compare initial setup, idle, tracked edit, upload echo, unrelated-account change, partial-folder addition, large move-in, overdue inventory, large paginated feed and reconnect. Report latency, request categories and persistence costs separately.

The existing [performance report](sync-performance.md) records a one-request clean poll and targeted structural discovery on a 537-subfolder fixture. Its timings are provider simulations and are a historical comparison. Repeat under the same settings for any implementation change before claiming improvement.

Run the focused suites during each increment, then `npm test`, `npm run check`, `npm run lint` and `npm run build` for completed code changes. Run the optional benchmark with `SYNC_BENCHMARK=1 SYNC_BENCHMARK_LATENCY_MS=15 npm test -- src/panel/discovery-benchmark.test.ts`. Validate with a disposable Drive folder and desktop/iPhone vaults, including simultaneous edits, offline creates/renames/deletes, restart during recovery, foreground catch-up, and free/reopen of an attachment. Compare bytes, IDs, conflict copies and pending work after both devices settle.

Deliver each independent change for review with its invariant/test evidence. Respect the repository's upstream-based branch convention for independent fixes and identify any real dependency on the fork's incremental coordinator. Choose the contribution target before branching. Existing manual repair and hourly reconciliation remain the recovery paths during rollout. An installed plugin needs a separate build and installation step after review.

## Verification of this planning baseline

- The focused inventory, coordinator, startup recovery, discovery integration and plugin-wiring run passed 118 tests.
- `npm test` passed 831 tests. Its two opt-in performance tests were run separately and passed. The first sandboxed suite attempt blocked 13 local-loopback authentication tests with `EPERM`; the full rerun with local socket access passed.
- `npm run check` passed.
- The optional benchmark run used `SYNC_BENCHMARK_LATENCY_MS=0`. Initial setup used 538 folder listings, 1,235 media requests and 9,243 total requests. A clean poll used one Changes request and no listings, media or saves. A tracked edit used zero listings, one media request and nine total requests. A nested folder-and-note addition used two listings, one media request and 23 total requests. These confirm request behavior on the pulled baseline; timing comparisons require matching the earlier 15 ms simulation settings.
- This planning change adds documentation. Live Google Drive and desktop/iPhone validation remain pending.
