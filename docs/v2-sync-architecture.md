# V2 sync architecture and design

Status: proposal for a new implementation, not a description of the current plugin.

## Purpose and scope

Build an Obsidian plugin that synchronizes a vault with one chosen Google Drive
folder on desktop and mobile. Preserve offline edits and recover from interruption
before optimizing transfer speed. Keep ordinary refresh proportional to changes
since the last checkpoint, rather than repeatedly enumerating Drive.

The starting model is sound:

1. Persist file and folder metadata.
2. Observe changes on this device and Drive.
3. Decide which operations are needed and execute them.

Two additions make that model safe: a baseline recording the versions this device
last synchronized, and durable intent recording operations that have not yet been
acknowledged. Without a baseline, different contents do not reveal which side
changed. Without durable intent, restarting can lose an upload or deletion.

This document defines responsibilities, state, protocols, failure behavior and
acceptance criteria. It does not authorize a rewrite, deployment, migration of an
existing vault, or changes to the current implementation.

## Product contract

- One vault, one bound Google account, one chosen working folder per connection.
  Vault paths are relative to that folder; discovery includes nested folders.
- Automatically synchronize ordinary notes, attachments, file creation, edits,
  renames, moves and intentional deletions in both directions.
- Keep notes available on mobile while allowing attachments to remain on Drive.
  Explicit downloads, offline pins and freeing device copies are separate actions.
- File contents travel directly between the plugin and Drive. An optional mobile
  authentication service handles authentication only.
- Work offline and resume pending work after restart. Mobile synchronization is
  primarily foreground work; continuous background execution is not promised.
- Preserve conflicting content and report unresolved decisions. Do not infer that
  a failed request, inaccessible file or missing listing entry authorizes deletion.
- Exclude credentials, operational ledgers, temporary transfers, recovery artifacts
  and the vault configuration directory from ordinary content synchronization.
  Any future settings synchronization needs its own explicit inclusion contract.

Initial exclusions: collaborative live editing, CRDTs, a central sync server,
automatic merging of arbitrary files, and transparent round-trip editing of Google
Docs/Sheets/Slides. Google-native documents appear as identifiable link notes;
shortcuts are excluded initially rather than followed outside the working folder.

## Architecture

```mermaid
flowchart TD
    Host[Obsidian events, startup and foreground] --> Local[Local observer]
    API[Drive API] --> Remote[Drive observer]
    Local --> Store[Device-local durable store]
    Remote --> Store
    Store --> Plan[Reconciler]
    Policy[Device download policy] --> Plan
    Plan --> Queue[Durable work queue]
    Queue --> Execute[Guarded executor]
    Execute --> Store
    Execute --> Vault[Vault adapter]
    Execute --> API
    Coordinator[Sync coordinator] --> Local
    Coordinator --> Remote
    Coordinator --> Execute
    Store --> Status[Activity and sidebar projections]
    Coordinator --> Status
```

These are logical boundaries inside one plugin, not services or a framework.
Use TypeScript domain types and small modules. Keep Obsidian and HTTP dependencies
in adapters so the actual coordination path can run against simulated providers.

| Component | Responsibility | Must not do |
| --- | --- | --- |
| Local observer | Capture events and recover missed local changes | Infer Drive deletions |
| Drive observer | Maintain remote observations, membership and feed checkpoints | Replace local content |
| Store | Persist observations, baselines, intent and checkpoints consistently | Treat cached metadata as current authorization |
| Reconciler | Produce deterministic decisions from observations and policy | Perform network or vault writes |
| Queue | Persist, coalesce and schedule operations with dependencies | Forget intent on cancellation |
| Executor | Validate and apply one operation, then record its outcome | Acknowledge a version it did not transfer |
| Coordinator | Own lifecycle, root binding, retries and shared tasks | Run a second independent sync pipeline |
| UI projections | Display current state and submit user intent | Own transfers or synthesize success |

The proposed names correspond to a metadata store, metadata refresher and sync
processor, with decision-making separated from execution for testability.

## Identity and durable data model

### Connection identity

Every record belongs to a binding containing a device installation ID, vault
instance ID, stable Google account ID, working-folder Drive ID and binding epoch.
The epoch changes when the working folder changes. Paths and account display names
are not identities. Every queued operation and callback carries its binding.

A local file has a provisional device-local entity ID before a Drive ID exists.
After creation, bind that entity to the returned Drive ID. Keep remote identity
through renames and moves. Resolve paths from parent identities and names, with
an index for efficient reverse lookup and collision detection.

Drive permits naming that cannot always be projected unambiguously onto a local
filesystem. Detect duplicate siblings, case/Unicode aliases, invalid names and
file/folder collisions before writing. Block the affected paths and preserve all
identities. Do not silently select the first match.

### Core records

| Record | Essential fields |
| --- | --- |
| Entity | Local entity ID, optional Drive ID, kind, binding, parent identity, projected path |
| Local observation | Presence, size, modification time, optional content fingerprint, observation generation |
| Drive observation | Parent, name, MIME type, version/revision, checksum when available, size, trash/access state, observation generation |
| Baseline | Last accepted local fingerprint and Drive content identity, accepted location, local materialization state |
| Materialization policy | Notes-only/all-files default, explicit pin, explicit eviction, actual downloaded version |
| Intent | Create/edit/move/delete/evict/download request, local generation, original baseline, durable content reference when needed |
| Work item | Operation ID, intent reference, expected generations, prerequisites, state, attempts, retry time, last error |
| Tombstone | Intentional deletion, target IDs, captured baselines and descendant set, per-item outcome |
| Discovery journal | Binding, captured feed token, completed listing receipts, pending events, replay position, incomplete scopes |
| Feed checkpoint | Token and query scope whose effects are already durable, plus inventory completeness |
| Conflict | Identities, preserved content references, reason, possible user actions |

Keep content state, availability, work state and errors separate. A file can have
unsent edits, an upload error and an available device copy simultaneously. A
Drive-only attachment can be fully accounted for without being downloaded.

An absent observation is not a deletion intent. An unknown baseline is not an
unchanged baseline. A metadata version is not automatically a content checksum.
Folder status is an aggregate of descendants and discovery completeness.

### Persistence and resource contracts

Use one coordinator and one device-local transactional metadata store per binding.
Store identities, observations, accepted baselines, generations, intent, jobs,
artifact references, errors and checkpoints. Never put file bytes, base64 payloads
or entire file buffers in these records. UI and worker queries select bounded
metadata; listing thirty issues must not read artifact bytes. Commit changed
records incrementally instead of exporting the entire database per item.

Prefer an established transactional engine. SQLite is the first desktop candidate;
qualify its actual runtime/VFS, locks, flush acknowledgement, crash recovery,
capacity and backup/restore behavior. A desktop result does not qualify iOS or
Android. Browser storage persistence/eviction must be tested in the actual host.
Do not build a new general-purpose journal as a shortcut around an unresolved
backend. Keep existing lab journals intact until explicit verified migration;
never create a new epoch merely because reopening failed.

Keep file artifacts separately, with three explicit ownership classes:

- Active download staging: normally one temporary file per active worker. Partial
  failed downloads may be discarded and restarted without changing vault content.
- Pending uploads: immutable captured generations, coalesced only when safe; active
  and newer unacknowledged generations retain independent ownership.
- Recovery: conflicting and prior content retained under an explicit byte-accounted
  policy. Unpublished edits and unresolved conflicts cannot be discarded for quota.

Publish and verify artifacts durably before committing references. Remove durable
references before reclaiming artifacts. A crash may leave an unreferenced artifact;
conservative collection is preferable to a missing referenced version. State,
credentials and artifacts must actually remain device-local, excluded from ordinary
content synchronization and protected by binding checks after restore.

Bound worker count, transfer buffers, pending local capture and metadata queries.
Use streaming or bounded byte ranges through qualified adapters. RAM must track
active buffers and metadata, not the total bytes in the pending queue. Temporary
disk tracks active downloads; upload snapshots and recovery have separate budgets.
An unsupported/oversized/unreadable file records an item issue and permits unrelated
work. Uncertain metadata persistence stops mutations for that binding until reopen.

### Failure and identity recovery

Selecting the same account/root is a no-op. A changed root uses an explicit binding
transition that retains old pending work. Reopening failures never reset identity.
Keep structured error categories: transient requests retry with jittered backoff;
provider-confirmed invalid folder-list tokens restart only that listing. Google
Changes tokens are documented as non-expiring and are not routinely reset on restart.
Commit feed effects/pending observations before advancing their cursor.

Represent namespace issues separately from content conflicts. Fresh complete sibling
proof can retire an obsolete duplicate/invalid-name issue, but cannot erase preserved
content conflicts. Retain every Drive ID when projections collide. Missing listings,
access failures and remote removals do not by themselves authorize local deletion.

## Observation and discovery

### Local observation

Subscribe to Obsidian events before the startup scan, buffer events during scanning,
and replay them afterward. Record intent promptly; debounce transfer scheduling,
not the only durable record of an edit. Events accelerate detection but cannot
recover edits made while the plugin was stopped.

At startup, enumerate included local files and compare inexpensive metadata with
saved observations. Hash changed candidates and files whose state is uncertain.
Size and modification time are hints, not proof of unchanged bytes; an explicit
integrity check may reread all content. Reconcile event generations so a scan
result cannot overwrite a newer observation. An unchanged metadata observation does
not authorize replacing an existing device copy; the download protocol requires a
fresh comparison of its actual bytes against the accepted local baseline.

Identify executor-originated writes by expected operation and content generation.
Do not suppress all events at a path for a time window, which could hide user edits.
An external rename discovered only after restart may be ambiguous; preserve it as
uncertain rather than guessing a destructive identity mapping from matching bytes.

### First Drive inventory

1. Validate account and working-folder identity and capture a Changes start token
   before enumerating the folder tree.
2. Enumerate every page of each included folder. Persist complete folder receipts
   and pending metadata in bounded batches. Partial listings are incomplete.
3. Validate names, identities and membership. Build observations without treating
   listing absence as proof of deletion.
4. Replay the feed from the captured token. Apply changes and invalidate affected
   listing receipts, including subtrees for moved folders. Repeat affected discovery
   as needed; the inventory is not an atomic Drive snapshot.
5. Commit a completed baseline-inventory marker and the caught-up cursor only when
   all required discovery and replay effects are durable. Unresolved scopes remain
   visible and must not authorize absence-based cleanup.

Independent, validated files may download before the full inventory completes.
Do not upload a local-only path until its complete sibling namespace and ancestry
have been checked for an existing remote identity. Scope completeness prevents
partial discovery from manufacturing duplicate creates or deleting good data.

On first pairing, neither existing side has a shared baseline. Adopt equal contents
only after verification; preserve different same-path contents as a conflict.
Transfer one-sided files only after the other side's namespace is sufficiently
known. Empty initial stores must not make every absent file look deleted.

### Incremental Drive observation

Poll `changes.list` using the saved token on a configurable cadence, on reconnect
and on return to the foreground. Consume every page, and durably commit the page's
observations or pending events before advancing its position. Transfers need not
finish before cursor advancement if their required work is already durable.

The feed describes current changed-file state rather than a replayable sequence
of every intermediate edit. Processing must be idempotent. Replayed events must
not regress a newer observation or duplicate an acknowledged operation.

The API lists changes for a user or shared drive, not an arbitrary chosen-folder
subtree. Filter with the maintained parent graph and resolve uncertain ancestry.
Picker and feed metadata may include items outside the working folder; content
access and mutations require a fresh boundary check.

A folder moved into the root requires recursive discovery of existing descendants.
Moving a tracked folder out affects descendant membership even if each child has
no separate event. Unknown or removed parents make membership uncertain until
resolved; uncertainty pauses affected mutations.

A `removed` feed event can indicate loss of access as well as deletion. Preserve
local edits, keep the prior identity and surface access failures. Never translate
every removed event directly into local deletion.

### Repair and checkpoint recovery

A valid saved store uses the incremental path after restart. A long idle period
alone is not a reason to enumerate Drive again: the documented Changes page tokens
do not expire. Missing, rejected or incompatible checkpoints and changes in binding
or query scope need explicit recovery; do not reset on ordinary network/auth errors.

Offer a full check for integrity verification and recovery. Persist progress,
reuse completed receipts only after replaying invalidating changes, and preserve
local observations, baselines, intents and conflicts while rebuilding the remote
inventory. A new inventory never makes offline work disposable.

## Reconciliation rules

The reconciler consumes the latest observations, baseline, policy and outstanding
intent. It returns no-op, proposed operations, a request for more observation, or a
conflict. It does not call Drive or the vault.

For content with a known common baseline:

| Local content | Drive content | Decision |
| --- | --- | --- |
| Unchanged | Unchanged | No transfer |
| Changed | Unchanged | Upload the captured local generation |
| Unchanged | Changed | Download if materialization policy requires it |
| Changed | Changed, equal bytes | Verify and advance the baseline |
| Changed | Changed, different bytes | Preserve both and report conflict |
| Intentionally deleted | Unchanged | Guarded remote deletion |
| Intentionally deleted | Changed or unknown | Conflict; preserve Drive content |
| Changed | Confirmed deleted | Conflict; preserve local content |
| Absent by eviction | Changed | Update metadata; download only by policy/request |

Reconcile location separately from content. A remote rename and local content edit
may be compatible. Competing moves, a destination collision, or uncertain identity
require a conflict. Never use wall-clock timestamps to choose a winner.

Initially, conflict handling preserves separate versions and asks for a choice.
Automatic text merging is deferred; it needs retained base content and dedicated
merge semantics. A checksum alone is insufficient for a three-way merge.

## Queue and execution protocols

### Scheduling and ownership

Persist work before starting it. Coalesce superseded edits when safe, retain the
original deletion baseline, and express dependencies such as parent creation before
child creation. Use bounded transfer concurrency and per-entity/subtree exclusion
for conflicting operations. A tree move cannot race a child eviction or deletion.

Exactly-once effects across local storage, filesystem and Drive are not assumed.
Use replayable intent, idempotent application where possible, and recovery probes
for ambiguous outcomes. Each work item transitions through pending, running,
retry-wait, blocked/conflict, completed or superseded. After restart, previously
running work requires verification rather than automatic success or blind replay.

### Upload and create

1. Capture recoverable bytes for a local generation and persist its intent.
2. Validate binding, current ancestry, identity, destination and remote baseline.
3. Upload the captured bytes using the selected preservation protocol.
4. Persist the returned remote identity/version and acknowledge only the uploaded
   local generation. If the user edited meanwhile, leave the newer intent pending.

A preflight revision check followed by an unconditional upload is not atomic.
For V2, retain uploaded blob revisions as an explicit recovery measure and preserve
observed conflicts locally. This protects retained plugin versions within provider
limits; it does not provide atomic compare-and-swap or preserve every external
writer's version. Surface revision retention/storage limits and failed retention.
An upload that might have succeeded before a lost response remains uncertain until
verified. Do not claim race-free shared-file replacement without proven provider
semantics. If stronger guarantees are required, evaluate immutable per-write blobs
with an explicit coordination protocol as a separate product/storage decision.

For creates, investigate pre-generated Drive IDs for supported file types to make
retries target the same identity. Validate this protocol before implementation.
Otherwise persist an operation marker and resolve unknown outcomes before another
create. Neither approach prevents two independent devices from creating distinct
IDs at the same path. Detect that collision and preserve both.

### Download and local replacement

Use an explicit recoverable lifecycle:

`queued -> downloading -> verified -> publishing -> completed`.

Download into a device-local temporary artifact, verify remote generation and
available checksums, then persist its reference. An interrupted partial download
may restart from zero. No empty vault placeholder certifies completion. Before
publication, read actual local bytes and require the accepted baseline even when
size, modification time and generation appear unchanged. Recheck account/root,
identity, current generation and pending intent after asynchronous reads.

Before changing vault content, durably record publication intent with incoming
artifact, expected destination and recovery obligations. Use a qualified guarded
host primitive. For text, prototype expected-baseline validation inside Obsidian's
synchronous `Vault.process()` callback. Its documented contract does not establish
an OS-wide lock against independent external writers. Binary APIs require separate
qualification; atomic rename alone is not a conditional replacement primitive.
Absent-target publication must refuse an intervening creation. Unsupported writes
preserve both versions and remain blocked instead of weakening the guard.

After successful publication, durably commit the accepted baseline and completion
before releasing artifact ownership. Database transactions do not atomically include
vault files or Drive requests. After a crash in this interval, inspect actual
destination content and the saved operation to acknowledge installed bytes, resume
safe work or report a conflict. Never blindly replay a replacement or infer success
from a missing temporary path. A local fingerprint mismatch preserves newly found
edits and incoming content without advancing the baseline.

For uploads, retain immutable generation artifacts and acknowledge only transferred
generations. Prefer resumable upload sessions for large/interruption-prone transfers;
query the server's accepted offset after uncertainty. Session and create identity
must remain durable. Retention is not atomic remote compare-and-swap.

### Deletion

Persist a tombstone with identity and baseline before scheduling a remote delete.
For a folder, capture descendants and process known files individually; never let
a recursive trash operation remove children created later by another device.
Revalidate each file and use a verified conditional metadata mutation when available.
If the required precondition cannot be enforced, block automatic destructive work
rather than silently weaken it. Keep remote folder containers initially.

Before applying a remote deletion locally, check actual contents, pending edits,
active transfers and all descendants, including untracked local files. Distinguish
confirmed deletion, movement outside the working folder and loss of access.
Conservatively preserve uncertain or edited device copies. Use recoverable local
trash/history for propagated deletion and record per-file outcomes for restart.

### Eviction and on-demand downloads

Eviction removes only a verified, unchanged device copy with no pending transfer
or descendant work, retaining its Drive identity and baseline. Record an explicit
eviction marker before removal so a crash cannot turn absence into a user delete.
Serialize eviction with edits and downloads; recheck content immediately before
removal. Subsequent discovery must not redownload an explicitly evicted attachment.

Pinning requests persistent device availability. An explicit open/download may
materialize one attachment without changing the default policy. Locally created
attachments upload regardless of the automatic download policy. Downloaded files
continue syncing; an on-demand copy is not an untracked cache.

## Lifecycle, progress and authentication

One coordinator owns the binding and all tasks. Startup, polling, manual refresh,
reconnect, repair and download commands enter this coordinator. Joining callers
subscribe to the same live phase, remaining work, counters and active request.

Cancelling a joining caller detaches that caller. Owner cancellation stops admitting
new work and safely drains or interrupts existing requests while preserving durable
intent. Closing Activity does not cancel background synchronization. A cancelled
request can have an uncertain provider outcome and must be verified on retry.

Root changes stop admission, invalidate the old epoch, and drain or account for
in-flight work before a new binding starts. Late callbacks cannot mutate the new
binding. Keep old-root pending work recoverable; require a user decision to abandon
it. Disconnect pauses remote work without erasing offline edits or changing account
ownership.

Publish a common status projection for Activity and the sidebar. Separate scanning,
transferring, retrying, waiting for sign-in, conflicts and terminal outcomes.
Discovery totals can grow; show counts found so far instead of a fabricated overall
percentage. Expose the last successful metadata check separately from content
availability and pending edits. Record bounded diagnostics without tokens or file
contents; keep path-bearing diagnostics local unless explicitly shared.

Use independent device authentication. Desktop uses supported OAuth with PKCE and
state validation. Mobile authentication requires a verified host-supported flow or
an authentication-only HTTPS broker; a broker must never proxy file transfers.
Keep secrets and pending authentication state device-local. Never distribute a
confidential OAuth client secret in the plugin. Refresh failure pauses requests,
retains work and offers reconnection to the bound account.

Broad Drive access is required for arbitrary recursive folder workflows. Enforce
current ancestry and path validation before content transfers/mutations, and refuse
mutations of the working root. A cached graph is not authorization. Google cannot
atomically bind an ancestry read to a later file request, so concurrent movement
remains a provider-boundary race that must be documented.

## Expected performance

Let N be included local files, F the folders enumerated remotely, C the account/feed
changes since the cursor, and A the affected subtree size.

| Action | Expected work |
| --- | --- |
| First connection | Local scan plus paginated remote folder inventory and catch-up; transfers by policy |
| Unchanged poll | Feed request/pages, normally no tree listing or content reads |
| Ordinary tracked-file edit | Relevant feed/local event, baseline checks and one guarded transfer |
| Folder moved into root | Feed processing plus discovery proportional to A |
| Restart with valid state | Load store, O(N) local metadata scan, O(C) feed processing and pending-work recovery |
| Explicit full check | Broader local/remote verification; checkpointed and resumable |

Network cost depends on pages, validation requests and latency, not only item count.
The feed can include unrelated account changes. Hashing every local file on every
startup would add content-size cost and should be reserved for uncertain files or
an explicit integrity check. Loading a large store also has a cost; incremental
persistence must avoid rewriting it for each event.

Measure initial inventory time, unchanged startup time, feed pages, folder listings,
validation calls, transferred bytes, queue age and memory on representative desktop
and mobile vaults. Set numeric targets after a baseline measurement. A restart
should not routinely enumerate every Drive folder when its saved state is valid.

## Verification and delivery plan

See the [implementation plan](v2-sync-implementation-plan.md) for repository seams,
dependency gates, feasibility spikes and milestone completion criteria.

Build a fresh core behind adapters rather than transplanting current managers into
new names. Implement in increments, each with crash/failure coverage before moving
on:

1. Domain model, persistence contract and deterministic reconciler. Verify schema
   recovery and mobile persistence before selecting the backend.
2. Read-only inventory, local observation, feed replay and resumable discovery.
   Demonstrate that unchanged restart avoids recursive Drive enumeration.
3. Durable creates/uploads/downloads with baseline, fresh local fingerprint and
   generation guards. Verify restart and ambiguous responses before enabling
   automatic writes.
4. Moves, collisions, conflicts and guarded deletions with recovery history.
5. On-demand policy, pinning, safe eviction, lifecycle UI and mobile validation.
6. Explicit migration/import tooling and release qualification on disposable vaults.

The proposed delivery gates include the following integration scenarios through the
real coordinator, queue and adapters, not only direct state mutations:

| Scenario | Required result |
| --- | --- |
| Edit during scan/upload/download | Newer local generation remains pending or blocks replacement |
| External edit while stopped preserves size and modification time; Drive also changes to different bytes | On restart, fresh fingerprint blocks replacement despite unchanged recorded generation; local bytes and downloaded version survive, conflict stays visible and baseline stays unchanged through another restart |
| Edit between local fingerprint comparison and replacement | Guarded replacement prevents overwrite; changed device bytes and downloaded version remain recoverable |
| Two devices edit/create the same path | Recoverable versions or visible collision, no silent identity selection |
| Delete versus edit; folder delete versus new child | Edited/new content preserved |
| Feed page saved, crash before/after cursor commit | Replay is safe; no skipped durable work |
| Create succeeds, response lost | Probe before retry; no blind duplicate creation |
| Folder moves into/out of root | Descendant membership updated; current boundary enforced |
| Partial listing, permission loss, missing parent | Incomplete scope stays visible; no absence-based deletion |
| Eviction interrupted or raced by an edit | No propagated deletion and no loss of unpublished content |
| Offline work, restart, reconnect | Durable intent resumes with the original conflict baselines |
| Root change during transfer | Old callbacks cannot alter the new binding |
| Join before/during/after discovery, with/without Activity | All subscribers see current phase/work/request; cancellation scopes remain distinct |
| Failure followed by reconnect and late subscription | Retry wiring and Activity/sidebar remain consistent |
| Storage full or failed checkpoint write | Retain recoverable work; do not advance unsafe checkpoints |

Inject crashes between durable steps and simulate provider responses, filesystem
failures, delayed requests, retries and independent device stores. Keep strict
assertions on content preservation and checkpoint ordering. Tests using simulated
providers do not establish Google's live conditional-write behavior or mobile
filesystem guarantees.

Before release, run disposable-vault trials on desktop and mobile covering cold
launch, suspension, authentication refresh, revoked access, concurrent edits,
renames, deletions, attachment eviction and recovery. Verify live revision retention,
conditional mutation and interrupted-transfer behavior. Do not use production vaults
as the first integration test.

Migration is a separate implementation task. Import only verified identities and
baselines, preserve old metadata and unsent content for recovery, and explicitly
handle pending deletions. Do not treat a V1 ledger as trusted V2 state or blindly
start a new initial sync over an existing populated vault. Avoid simultaneous sync
engines targeting the same vault during cutover.

## Decisions still requiring implementation evidence

- Cross-platform durable storage backend and filesystem replacement semantics.
- Exact provider protocols for conditional destructive mutations and unknown create
  outcomes, including pre-generated IDs and any operation markers.
- Adequacy of retained revisions for the product's concurrent-write contract, and
  retention management before provider/storage limits are reached.
- Treatment of ambiguous offline renames and moved-out/access-revoked content.
- Supported account/shared-drive configurations, OAuth distribution requirements,
  mobile authentication flow and minimum host versions.
- Recovery-history location, quota, retention settings and user-visible cleanup.

These are explicit validation tasks, not guarantees that the proposed mechanisms
already work on every provider endpoint or host.

## Primary API references

Consult these again when implementing endpoint-specific behavior. In particular,
verify conditional requests and upload guarantees rather than assuming a preflight
check provides atomicity.

- [Retrieve changes](https://developers.google.com/workspace/drive/api/guides/manage-changes):
  initial tokens and consumption of current changed-file state.
- [changes.list](https://developers.google.com/workspace/drive/api/reference/rest/v3/changes/list):
  pagination, user/shared-drive scope, query parameters and non-expiring tokens.
- [Change resource](https://developers.google.com/workspace/drive/api/reference/rest/v3/changes):
  removed events and loss-of-access semantics.
- [File resource](https://developers.google.com/workspace/drive/api/reference/rest/v3/files):
  identities, parent metadata, versions and optional content checksums.
- [Manage revisions](https://developers.google.com/workspace/drive/api/guides/manage-revisions):
  retention behavior, limits and storage consequences.
- [files.update](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update):
  upload/update parameters and retained blob revisions.

## Storage/publication qualification evidence

The [host contract report](v2-host-contracts.md) records actual host versions, tested
capabilities, failures and open gates. The macOS lab currently selects descriptor-relative
native SQLite and filesystem CoW snapshots; neither choice is a mobile qualification.
Simulated providers, macOS filesystem tests
and an actual Obsidian renderer are distinct evidence categories. Storage and
publication qualify independently; neither an available SQLite module nor a rename
unit test establishes cross-platform write readiness.
