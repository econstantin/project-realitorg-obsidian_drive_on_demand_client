# V2 implementation status

Working branch: `codex/v2-sync-core`, based on fork `main` at `571c9fc`.

## Goal and constraints

Implement a fresh sync core from first principles, with a stateful mock Drive API,
durable successful-work checkpoints, isolated partial failures and efficient
incremental refresh. The user's implementation instruction supersedes the earlier
plan's suggestions to reuse existing managers/adapters. New code imports no legacy
sync, auth, HTTP, UI or storage implementation. Existing plugin behavior is untouched.
The user authorized local installation in the two disposable test vaults. Commits,
pushes, production-vault access and unconfigured live Drive mutations remain outside
the authorized work.

## Implemented scope

`src/sync-v2/` contains the independent domain, synchronous transactional store,
pure content reconciler, coordinator and simulated Drive/vault/persistence adapters.
The core supports recursive paginated inventory, durable per-page/per-folder
receipts, account/binding and fresh ancestry/projection checks, incremental changes,
local event capture, folder/file creates, uploads, guarded downloads, conflict
preservation, retained upload revisions, recovery artifacts, retry backoff, bounded
concurrency and shared subscriptions with separate owner/joiner cancellation.
Explicit full checks retain their scope when joining another run.

Successful folders/transfers survive sibling failure and engine reconstruction.
The work queue stores immutable artifact references and acknowledges only captured generations;
uncertain outcomes are verified before retry. Failed storage acknowledgements
invalidate the open store and require authoritative recovery. No-op metadata
planning is batched; completed folder metadata and queued-path indexes avoid copying
whole inventories or staged blobs per file. An unchanged poll makes one feed request
and no persistence writes or folder/content requests.

The core now has desktop-only lab plugin builds, a native descriptor-relative vault
adapter, transactional SQLite metadata with OS locking, separate artifact files, a persistent mock server, and fresh
Google HTTP/desktop OAuth adapters. Both test-vault installations are verified.
Compiled-plugin tests exercise actual temporary files, event wiring and reload.
Actual Obsidian storage/publication probes now have scoped evidence; full native UI and live Google qualification remain open.
Existing-file replacement and unqualified mobile/production use remain blocked.

## Review and verification

Three independent reviewers examined foundations, engine/data safety and recovery/
performance. Reproduced findings became focused regressions before fixes. Covered
failures include stale staged downloads, clean-startup bytes mistakenly treated as
edits, delayed observers outliving executor writes, newer local edits during upload,
unknown-checksum outcome probes, namespace changes before retry, fatal worker drain,
foreign/incomplete binding metadata and concurrent mock-create/retention races.

The first reviewed 10,000-sibling inventory took 70,347 ms and simulated 106.48 MB
of writes. The final core's notes-only mock benchmark is approximately linear:

| Drive-only attachments | Time | Simulated writes | Commits | Folder pages |
| --- | --- | --- | --- | --- |
| 1,000 | 51 ms | 0.75 MB | 20 | 10 |
| 2,000 | 74 ms | 1.52 MB | 38 | 20 |
| 5,000 | 195 ms | 3.84 MB | 92 | 50 |
| 10,000 | 404 ms | 7.69 MB | 181 | 100 |

These are local simulations with zero downloads, no network latency and no mobile
filesystem cost. Deterministic tests enforce linear persisted-byte and request/
commit budgets rather than a fragile wall-clock threshold.

Initial core verification checkpoint, 2026-12-20:

- `npm test -- --run src/sync-v2`: 73 passed.
- `npm test`: 951 passed; 3 existing benchmark tests skipped.
- `npm run check`: passed.
- `npm run lint`: passed with 9 existing warnings, none in `src/sync-v2`.
- `npm run build`: passed. The default plugin still uses V1; this is a regression
  build, not an installation or V2 runtime qualification.
- Whitespace and relative-document links: passed.

Independent review findings were reproduced and fixed without weakening their
assertions. The last review found no further concrete defect in the generalized
saved-page invalidation rule. This does not establish absence of all bugs or live
provider/host guarantees.

## Remaining work and release gates

- Qualify a real device-local persistence/staging backend on desktop, iOS and Android.
- Prove guarded create/replacement against intervening external writers on each host;
  keep unsupported writes blocked. Atomic rename and plugin locks alone are insufficient.
- Complete live qualification of the implemented Google HTTP/auth and desktop
  filesystem/event adapters; qualify mobile separately.
- Qualify the new lab Activity/sidebar in the native Obsidian UI. Each test vault
  runs one lab engine; V1 stays separate.
- Implement location reconciliation, guarded deletion, conflict-resolution commands,
  native-document link notes, pin/explicit-download/eviction controls and retention UI.
  Current ambiguous moves/removals are preserved and blocked, not silently applied.
- Implement explicit verified V1 import, migration/rollback and live-device trials.

M0 remains open because live host/provider qualification is not complete. M1–M3
have simulated-core coverage only; do not mark their full delivery gates complete.
See the implementation plan and architecture for acceptance requirements.


## Obsidian desktop test-build increment

Vaults are `.test-vault-mock` and `.test-vault-e2e`, each with one V2 lab plugin.
Track only app/community-plugin/backend configuration through an allowlist; ignore
content, generated builds, workspace state, credentials and operational journals.
User authorized implementation and local installation of these test builds, not
commits, pushes or unconfigured live Drive mutations.

- [x] Rename/prepare vaults and configuration allowlists.
- [x] Desktop durable journal and exclusive-create filesystem adapter with tests.
- [x] Persistent mock backend and fresh Google HTTP/desktop-auth adapters with tests.
- [x] Obsidian events, lifecycle, Activity UI and test-plugin entry point.
- [x] Separate build/install commands and both installed plugin bundles.
- [x] Independent review, repository checks and installation verification.

Existing-file replacement remains fail-closed until host external-writer protection
is established. These first desktop lab builds must expose the blocked state and
retain both versions rather than claim atomic compare-and-swap.


## Folder-confirmation UI regression

A successful `Use test folder` save rebuilt Settings and reset its confirmation
control, making a saved selection look lost. The compiled-plugin settings test
reproduced the exact reset before the fix. Confirmation is now scoped to the
selected folder, retained across redraws/retries and invalidated by a changed ID.
Settings display the saved folder and connection readiness; the apply button is
disabled without confirmation or during a save. Initialization completes before
checking an existing root binding so an in-flight startup cannot bypass that check.

Latest validation: 975 repository tests passed (3 existing benchmarks skipped),
including 4 compiled-plugin tests covering event/reload and settings interactions.
Type-check and both builds passed. Lint has 9 pre-existing warnings plus one lab
settings-search compatibility warning for Obsidian 1.13+. Both installed bundles
match the latest builds; existing credentials, configuration and journals were
preserved. Reload the V2 Lab plugin in an already-open vault to load this update.
Changes remain uncommitted.


## Live e2e monitoring and journal capacity

The user configured the real-Drive vault and initiated its first check. Read-only
journal monitoring confirms recursive discovery is advancing and completed folder
receipts are durable. Duplicate/unsafe names are held as namespace conflicts;
this partial observation does not qualify content transfers or restart on Google.

Independent review reproduced a P1 storage defect: commits could grow the journal
beyond the 1 GiB maximum accepted at startup, making acknowledged work unavailable
after restart. The journal now checks cumulative framed size inside its serialized
commit queue before appending, initializes that size after tail recovery, and
advances it only after the native fsync acknowledgement. An overflowing commit
stops sync while preserving the reopenable ledger. Exact-boundary, queued-commit
and reopen tests cover the fix. The regression failed before the change.

This is a capacity safety guard, not compaction. Qualified compaction/blob storage
is still required for larger datasets; do not bypass the startup memory limit.
Both test-vault bundles include the fix, but an already-open plugin needs reloading.
Credentials, vault content and the live journal were preserved.

Validation for this increment: 977 repository tests passed (3 existing benchmark
skips), including 99 V2 tests. Type-check, focused lint, both lab builds and
installed-bundle comparisons passed. Independent review found no further concrete
issue in the capacity change. Live first-sync qualification remains in progress.

## Contract repair, 2026-12-20

The audit found content-bearing metadata, scan-wide attachment failure, same-root
epoch resets, stale namespace issues and indefinite invalid-listing-token retries.
Earlier passing checkpoints are historical, not evidence that these cases work.
At takeover, desktop tests reproduce 9 failures/4 passes from an incomplete
JournalSession/FileJournal interface refactor. Original ledgers and credentials
remain untouched. The current repair starts with the plan's contract checklist
and [real-host evidence](v2-host-contracts.md). Mobile qualification remains open.

### Contract repair outcome

The architecture and plan now specify metadata-only transactions, file artifacts,
separate ownership/budgets and crash-aware publication. New desktop lab state uses
SQLite and schema2 content references; old journals are refused and retained until
verified migration. No existing lab installation was upgraded.

Implemented: bounded/coalesced captures with durable admission, coherent CoW source
snapshots, immutable absent-target publication, per-item scan issues, startup orphan
collection per binding, completion/adoption cleanup, same-root retry identity,
namespace ancestor guards/recovery, invalid listing continuation recovery and
bounded range/resumable artifact transfer paths and reception-time HTTP limits. Independent review regressions
also cover stale artifact enqueue, malformed-reference GC and capture counters.

See the host report for actual positive and negative evidence. Existing-file
replacement, mobile hosts, legacy migration, state-location/backup qualification
and live Google transfers remain open. Earlier capacity-journal fixes are historical;
the new backend does not select that format or silently reset a failed ledger.


Final validation: 1,014 repository tests passed (3 existing benchmark skips),
including 136 V2 tests. Type-check, production build and both lab builds passed.
Lint completed with zero errors and ten pre-existing warnings. The repeatable
probe passed in actual Obsidian 1.15.1, including SQLite 3.51.0 transactions,
129 MiB artifacts, coherent snapshots and competing absent-target publication.
CLI access was restored to disabled and verified. No bundle was installed, no
legacy ledger was migrated, and no live Google mutation was made.
