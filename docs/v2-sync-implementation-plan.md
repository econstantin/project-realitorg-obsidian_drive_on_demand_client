# V2 sync implementation plan

Status: implementation started. See the [implementation status](v2-sync-implementation-status.md)
for verified scope and open host/provider gates.

## Goal and starting point

Implement the [V2 architecture](v2-sync-architecture.md), including the fresh local
fingerprint guard, as a new core behind adapters. Deliver automatic two-way sync,
durable offline recovery and on-demand attachments without weakening the design's
data-preservation requirements.

Planning baseline: architecture commit `ada8592`; inspected fork `main` commit
`571c9fc` (release 1.12.16). The architecture branch starts before many current fork
fixes. Start the V2 product implementation from a verified, current fork `main` and
bring in the architecture and this plan. Do not use the older architecture branch
as the implementation code baseline. This is product work; keep independent V1
correctness fixes on their existing upstream-based workflow.

Keep V1 as the default during development. Select the engine before constructing
sync managers, registering their events or running engine-specific migrations.
Exactly one engine may observe and mutate a given vault at a time. Test V2 on
disposable vaults; do not run a second engine against an active V1 vault as a
comparison mechanism.

The user subsequently authorized local implementation from first principles and
requested a stateful mock Drive API with edge-case tests and independent reviews.
That instruction supersedes the earlier reuse assessment. Live Drive mutations,
device installation, production migration, publication and deployment remain
separate actions, as do commits and changes to shared systems.

## Implementation seams

Build the core independently under `src/sync-v2/`; do not transplant or call legacy
managers, adapters or UI. Existing code remains the default while new behavior is
qualified. Retain repository test/build conventions and run their regression checks.

| Module | Interface and responsibility |
| --- | --- |
| Domain/reconciler | Explicit identity, content/location baselines and deterministic decisions without side effects. |
| Store | Atomic record-level commits, binding validation, authoritative reopen after uncertain writes and indexed lookups. |
| Coordinator | One operation owner, durable successful-work checkpoints, bounded requests, admission, retry and live subscriptions. |
| Drive adapter | Metadata/feed observations and guarded content operations; the stateful mock exercises the same interface. |
| Vault adapter | Fresh byte reads and host-qualified guarded creation/replacement; unsupported safety capabilities block writes. |
| Persistence adapter | Device-local state/staged bytes with verified durability; the simulated adapter supports fault injection and reconstruction tests. |

Split observers and executors as their implementation grows. Keep Obsidian and
HTTP dependencies in new adapters. Add a production storage backend only after its
host capability evidence meets the architecture. The memory test backend does not
establish production durability.

## Milestones and completion criteria

Each milestone is a dependency gate, not necessarily one PR. Split implementation
into coherent, reviewable changes and carry forward the completed regression suite.
A milestone is complete only when its implementation and listed verification pass.

- [ ] M0. Resolve host/provider feasibility and record supported capabilities.
- [ ] M1. Implement the durable domain core and failure-injection fixture.
- [ ] M2. Prove observation, shared lifecycle and incremental restart without content writes.
- [ ] M3. Enable recoverable content transfers on disposable vaults.
- [ ] M4. Add guarded structural changes, deletion and conflict resolution.
- [ ] M5. Complete on-demand storage policy and recovery controls.
- [ ] M6. Implement explicit, resumable V1 import and safe cutover preparation.
- [ ] M7. Qualify supported hosts and perform an approved release cutover.

### Current contract repair checklist

- [x] Record real desktop storage/artifact/publication evidence, including failure.
- [x] Replace content-bearing ledger records with metadata and artifact references.
- [x] Integrate the scoped desktop SQLite adapter; refuse old state pending verified migration.
- [x] Bound transfer buffers/capture, isolate item failures and publish no placeholders.
- [x] Fix same-root retries, namespace recovery and invalid folder-list tokens.
- [x] Run coordinator restart/race regressions and repository checks (1,014 passed; 3 existing skips).
- [ ] Qualify existing-file replacement against external writers (actual desktop probe failed; replacement remains blocked).
- [ ] Qualify legacy import, private storage placement/backup and live Google transfers.
- [ ] Qualify actual iOS and Android hosts before enabling those capabilities.

See [host evidence](v2-host-contracts.md). Desktop qualification begins with a
separate disposable local vault, no credentials, no Drive writes and no live ledger
migration. Temporarily enabled CLI access is restored after the experiment.

### M0. Feasibility before automatic writes

Produce a short capability report with exact host/library/provider versions,
experiments, results and unsupported cases. Consult current primary documentation
and verify behavior rather than inferring guarantees from the V1 tests.

Record V1 inventory/startup time, request counts, persistence writes and memory
on representative vaults before changing bootstrap. Use that baseline to set
numeric performance targets before M7 qualification.

| Question | Required evidence and resulting decision |
| --- | --- |
| Device-local durable state and staged bytes | Desktop, iOS and Android storage location, capacity, write acknowledgement, restart/suspension recovery, backup/restore behavior and foreign-state detection. Evaluate established SQLite transactions first; prove the selected runtime and avoid a bespoke journal fallback. Keep metadata separate from bounded file artifacts. |
| Existing-file replacement | Read actual bytes for a fresh baseline comparison and test writes occurring after that comparison. Establish how the host protects comparison through replacement, including external writers. Atomic rename and plugin locks alone do not meet this requirement. |
| First materialization | Verify that creating at an absent path cannot overwrite a file that appears concurrently. Define recovery for a crash before the baseline commit. |
| Drive creates and uploads | Verify an idempotent create protocol or durable operation marker/probe, lost-response recovery and revision retention requested as part of each blob upload. Record retention limits and failure handling. |
| Drive destructive/structural mutations | Verify supported preconditions and ambiguous-outcome probes for each operation. Keep automatic destructive work blocked when its required precondition is unavailable. |
| Account/host support | Define supported My Drive/shared-drive cases, permission failures and minimum Obsidian versions. Preserve current authentication and broker roles. Explicitly reject unsupported configurations. |

If guarded replacement cannot meet the architecture on a host, continue pure-core
and observation work but keep replacement blocked there. Record the blocker and
bring any required architecture/product trade-off to the user before enabling it.
Do not silently substitute a preflight check for an atomic guarantee. Live tests
that change Drive or install a plugin require separate authorization.

Exit: backend and per-operation capability decisions are recorded; unresolved
capabilities have explicit blocked behavior. No claim of write readiness rests
solely on simulated providers. Refine effort estimates after these spikes.

### M1. Durable core and a restartable fixture

Define binding-scoped identity, provisional entities, local/Drive observations,
accepted content/location baselines, materialization policy, intent, work items,
tombstones, conflicts and discovery checkpoints. Use explicit states for unknown,
absent-by-eviction, intentionally deleted and uncertain outcomes. Keep content,
availability and work health separate. Record fingerprint format/version so old
or missing fingerprints cannot be mistaken for current evidence.

Implement metadata-only records and the selected transactional store. No typed arrays, file contents or base64 are accepted in metadata. Implement separate file artifacts for bounded active downloads, immutable pending uploads and explicitly retained recovery. Stage and durably verify
bytes before committing a reference to them; commit intent before executing work.
Commit observations/pending events and cursor advancement together or with proven
crash-safe ordering. Garbage collection must never remove referenced, unacknowledged
or unresolved conflict content. Cover schema recovery, torn writes, failed commits,
storage exhaustion and interrupted compaction where applicable.

Implement the pure reconciler against the architecture's content/location rules,
including unknown baselines, equal contents, divergent edits and collisions. Return
decisions and prerequisites without network or vault writes.

Build a small fixture with persistent simulated disk/store state, a controllable
Drive provider, held requests, a fake clock and crash points. Restart by reconstructing
the core from durable state, not by keeping its old in-memory objects. Two simulated
devices share Drive but never their stores. Add failure controls as scenarios need
them rather than building a general simulation framework.

Exit: deterministic reconciliation tests pass; crashes cannot manufacture accepted
baselines, orphan pending intent or skip durable observations. Verify storage
adapter behavior on supported hosts in addition to simulated crash ordering.

### M2. Observation and coordinator, without content mutation

Wire local events before scanning, durable intent capture, generation-aware scan
replay and startup metadata recovery. Classify uncertain offline disappearance or
rename conservatively; absence alone never becomes a remote-delete instruction.
Create or recover verified baselines only through explicit content verification,
not metadata equality.

Implement initial token capture, paginated inventory, complete sibling receipts,
feed replay, affected-scope invalidation and incremental observation. Handle moved
subtrees, duplicates/case/Unicode aliases, excluded paths, Google-native link
projections, shortcuts, removed events, unavailable parents and incomplete listings.
Persist incomplete work before advancing a feed position. Discard a provider-rejected folder listing token only for that scope; do not expire Changes cursors on a timer. Fresh namespace proof can clear structural issues without deleting content conflicts. A full check rebuilds
remote observations while retaining local intent and conflict baselines.

Introduce the coordinator and the engine selection seam in `src/main.ts`. V2 in
this milestone may write its own ledger/staged artifacts, but must not modify vault
content or Drive content. Do not construct V1 managers or run their migrations in
V2 mode. Route startup, foreground, polling and explicit checks into the coordinator.
Implement minimal Activity/sidebar projections now, not after transfer work.

Lifecycle ownership contract: the coordinator owns admitted work and its binding;
the initiating task owns a shared run. Joining callers subscribe to the current
snapshot and detach on cancellation. Owner cancellation stops admission and safely
settles requests without deleting durable intent. Closing Activity only detaches UI.
Root changes stop old admission, retain old-binding work and reject late callbacks.
Auth failures pause requests; reconnect retries through the same coordinator.

Exit: unchanged restart uses saved state with no recursive folder enumeration;
partial discovery cannot authorize a create/delete. Hold real fixture work pending
and compare existing/late subscribers' phase, remaining work, counters and active
requests before, during and after discovery, with and without initial Activity.
Verify both UI surfaces across phase changes, failure/reconnect, owner/joiner
cancellation and terminal outcomes. Keep independent tasks' continuations distinct.

### M3. Durable queue and content transfers

Add byte-budgeted workers, bounded local capture and metadata-only UI queries. Use qualified streaming/range downloads and resumable large/mobile uploads, including status probes after response loss. Add bounded scheduling, parent-before-child dependencies, per-entity/subtree
exclusion, persisted retry/backoff and verification of previously running work.
Separate an uncertain provider result from failure; timeouts/cancellation never
justify blind replay or acknowledgement. Coalescing must retain newer generations
and original conflict baselines.

Implement captured-generation creates/uploads and staged downloads. Acknowledge
only the local generation actually uploaded. Verify ambiguous creates before retry;
preserve distinct IDs created concurrently at one projected path. Retention failure
keeps the upload pending and visible.

For replacement, read current bytes through the adapter and compare their fresh
fingerprint with the accepted local baseline even when size, modification time and
recorded generation match. A missing baseline or read failure blocks replacement.
Record a discovered edit durably, preserve both versions and report divergent
content as a conflict without baseline advancement. Recheck binding, identity and
intent after asynchronous work. Use only the guarded host protocol qualified in M0.
Persist verified -> publishing intent before vault mutation, commit baseline/completion after publication, then release references. Probe actual destination bytes after a crash; database transactions do not include filesystem effects. Retain prior content until its recovery obligations end.

Exit: prove restart at every durable step and ambiguous response point through the
coordinator/queue/adapters. Include this exact P1 regression: synchronize a file,
stop the plugin, change its bytes while preserving size/mtime, independently change
Drive to different bytes, restart and allow the download to reach its guard. Assert
the device edit is not replaced, both versions remain recoverable, conflict is
visible and the original baseline remains unchanged after another restart. Also
inject an edit between fingerprint comparison and replacement. Passing simulations
do not replace host evidence for that interval.

### M4. Moves, guarded deletion and conflict resolution

Reconcile location independently from content; implement durable local/Drive moves
with source/destination identity guards and restart probes. Preserve ambiguity for
offline renames, competing moves and destination collisions. Serialize folder work
with descendants rather than only locking its old path.

Persist deletion tombstones with captured baselines/descendants and per-file
outcomes. Use the qualified conditional mutation for files; retain remote folder
containers initially. Explain that empty folders may consequently reappear. Before
local deletion, check actual contents, all descendants, pending work and transfers;
use recoverable local history. Loss of access or an out-of-root move never silently
becomes a confirmed content deletion.

Expose conflict details and explicit resolution through the same durable intent
path. Preserve all versions until resolution is durably acknowledged; resolution
must revalidate that neither side changed while the user was deciding. Do not
implement automatic merging.

Exit: independent-device edit/delete and folder-delete/new-child tests preserve
new content. Cover partial delete retries, lost move/delete responses, collision
resolution, rename-during-transfer, root changes and restart during resolution.
Unavailable preconditions remain visible blockers rather than weakened checks.

### M5. On-demand storage and recovery controls

Implement device-specific automatic download policy, explicit downloads, pins and
eviction markers separately from actual materialization. Notes include `.md`,
`.canvas`, `.base` and identifiable Google document link notes. Locally created
attachments upload regardless of download policy; downloaded attachments continue
syncing. Never send generated link-note contents as Google-native media updates.

Eviction requires verified unchanged bytes, a current Drive original and no affected
pending/descendant work. Persist its marker before removal and protect the removal
against concurrent edits. Reuse the M0 host capability gates for destructive local
work. Subsequent scans do not convert eviction into deletion or automatic download.

Finish status/actions for retry, sign-in, conflicts and blocked capabilities. Add
recovery-history inspection/restoration, retention/quota visibility and explicit
cleanup policy. Retained revisions are recovery, not automatic merging. Recovery
artifacts, ledgers, temporary transfers and credentials stay excluded from ordinary
sync. Use `docs/terminology.md` for user-facing wording.

Exit: interrupted eviction, pin/download/evict races, storage full, remote updates
to Drive-only files and edited downloaded attachments retain their intended state
through restart. Exercise the real UI/coordinator path, including no open Activity.

### M6. Explicit V1 import and cutover preparation

Build a dry-run importer that reports verified/unverified identities, baselines,
pending uploads/deletes/renames, conflicts and device policy. Preserve the original
V1 state and recoverable content. Import into a new V2 store with a resumable marker;
never overwrite V1 ledgers or copy credentials between devices. Reverify imported
baselines and binding before authorizing V2 operations.

Stop V1 admission and drain/account for in-flight work before capturing the import
state. Reconcile changes made during migration before enabling V2 writes. Preserve
pending deletions explicitly; neither a fresh inventory nor an empty V2 store may
resurrect or discard them.

Define rollback from actual durable state. Once V2 has pending work or has changed
Drive, reactivating stale V1 ledgers is not a safe rollback. Export/reconcile V2-only
work before a separately verified transition. Define participating-device upgrade
order and test any supported V1/V2 coexistence on Drive before claiming compatibility.

Exit: repeated/interrupted import is idempotent and preserves offline work; failed
import leaves V1 recovery material intact. Validate rejection of foreign/unbound
state, root/account mismatches and stale baselines. No automatic production import.

### M7. Qualification and approved cutover

Run the complete architecture acceptance matrix plus retained V1 regression
coverage. Use disposable vaults on every declared supported host for cold launch,
suspension, reconnect, token refresh, revoked access, concurrent editing, rename,
deletion, attachments, recovery and migration. Record simulated versus live results
separately, including exact host/provider versions and any blocked operations.

Measure initial inventory, unchanged startup, feed/listing/validation requests,
bytes transferred, persistence writes, queue age and memory on representative
vaults. Compare against the recorded V1 baseline and set numeric acceptance targets
before qualification. Unchanged restart must avoid routine recursive enumeration;
persistence must not rewrite the whole inventory per event.

Exit: no known content-preservation regressions; supported write capabilities have
live evidence; recovery, retention limits and migration are documented. Obtain
separate authorization for installation, migration and release actions. Change the
default engine only after qualification. Retire V1 runtime code in a separate change
once the supported migration/recovery path no longer needs it.

## Verification and first implementation increment

For each behavior change, add focused tests through the appropriate real interface;
use the coordinator path for retry/subscription/transfer wiring. At milestone
completion run `npm test`, `npm run check`, `npm run lint` and `npm run build` on the
implementation checkout. Report pre-existing failures separately. Host/provider
spikes have their own evidence checklist and cannot be replaced by a passing suite.

The first implementation increment is M0: a bounded capability spike and report
for device-local storage, staged bytes and guarded replacement. The fingerprint
comparison/replacement interval is its first go/no-go question. Provider capability
checks follow before their corresponding operation is enabled. Do not start by
rewriting `main.ts` or building the entire queue before resolving these constraints.

Keep this milestone checklist current as implementation progresses. Record actual
results and remaining blockers here or in linked capability reports, without
marking simulated success as live validation. No calendar estimate is committed
until M0 establishes a feasible host/storage path.
