# Synthetic sync performance

Run `SYNC_BENCHMARK=1 SYNC_BENCHMARK_LATENCY_MS=15 npx vitest run src/panel/discovery-benchmark.test.ts`.
The main fixture has 537 initial folders and 4,848 files (1,235 eligible notes),
then adds a nested folder and note. It exercises the Changes API scan, scoped
Drive client, discovery, hydration, an in-memory vault and the local upload sweep.
Each HTTP request has a fixed 15 ms delay. The 150-note folder case can be run
separately with `-t 'note-heavy folder'`.

| Workload | 1.12.8 | Candidate | HTTP requests, before → after | State saves, before → after |
| --- | ---: | ---: | ---: | ---: |
| Initial | 128,842 ms | 114,549 ms | 6,554 → 11,334 | 6,015 → 4,780 |
| Unchanged poll | 32,719 ms | 224 ms | 1,614 → 1 | 2,311 → 2 |
| New nested folder and note | 33,045 ms | 13,449 ms | 1,623 → 2,705 | 2,318 → 1,081 |
| One folder, 150 notes | 10,501 ms | 3,493 ms | 606 → 1,059 | 604 → 454 |

Fresh scope and full relative-path checks before applying prefetched results increase discovery
requests. Metadata for one check is fetched concurrently and is not reused by
later operations. The candidate's initial pass made 538 listing, 9,560 metadata,
1,235 content and one Changes API request. Its saves totaled 468,097,114 bytes,
compared with 646,079,019 bytes for the baseline. The unchanged poll saved 87
bytes, compared with 212,615,830 bytes for the baseline.
An unrelated change elsewhere in the Drive account took 264 ms, three HTTP
requests, no folder listings and one state save in the candidate fixture.
A tracked note content edit took 390 ms, nine HTTP requests (one Changes API,
seven metadata, one content), no folder listings and three state saves. Its local
content and revision baseline were updated through the real pull path. No exact
1.12.8 tracked-edit sample was recorded; that version did a full root discovery
even for the unchanged poll shown above.

Clean polls still walk local files to recover missed creates; unknown local items
may require additional Drive requests. Full reconciliation runs on startup, after
failures or root changes, on the first check at least one hour after a successful
inventory, and for changes that may alter the selected root's inventory or local
paths. Content-only edits to already-synced files with complete, unchanged name,
parent and type are pulled through the Changes API without full discovery.
Unrelated account changes advance the cursor without discovery when their outside
ancestry can be verified. Unknown ancestry, including removals without parent
metadata, still triggers a full scan. A process restart also requires a new
inventory. Returning to the foreground forces a change check, not by itself a
full discovery.
The change feed's pagination
and final token follow the [Drive changes guide](https://developers.google.com/workspace/drive/api/guides/manage-changes).

These are single provider-simulated runs, not device measurements. The in-memory
persistence adapters clone and count their individual serialized records; actual
plugin-wide storage, network, Google Drive and iOS execution may behave
differently. The main fixture has a shallow initial tree and does not simulate
remote quota limits or network errors.
