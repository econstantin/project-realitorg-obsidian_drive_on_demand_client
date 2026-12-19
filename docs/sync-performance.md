# Synthetic sync performance

Run the two opt-in provider simulations from a checkout with dependencies installed.

```sh
SYNC_BENCHMARK=1 SYNC_BENCHMARK_LATENCY_MS=15 npm test -- src/panel/discovery-benchmark.test.ts
```

The main fixture has 537 subfolders and 4,848 files, including 1,235 eligible
notes. Each HTTP request has a fixed 15 ms delay. The harness exercises the scoped
Drive client, Changes API, real pull and hydration paths, a local upload sweep,
and serialized state adapters. The first timing covers the complete pass. The
test reloads the durable index and selection state and checks note contents,
Drive identities, revision baselines, content hashes, and the saved cursor.

## Reviewed head vs. updated PR

The before runs used the same fixture on the reviewed head `1cfef77`. For the
error samples the fake provider returned HTTP 503 at `/changes` on two consecutive
polls after the structural-change run. The updated run keeps the error visible
at the next simulated 15-second poll and attempts the endpoint again at 30 seconds.
The tracked-edit test changes the provider's revision and contents.

Initial sync completed in **64.0 s**, compared with **114.1 s** at the reviewed PR head (44% less time). HTTP requests fell 18% and adapter saves fell 55%. Adapter bytes fell 44%.

| Workload | Time (ms) | HTTP | Folder listings | Metadata | Media | Changes¹ | Saves | Adapter bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Initial sync | 114,083 → 63,987 | 11,334 → 9,243 | 538 | 9,560 → 7,467 | 1,235 | 1 → 3 | 4,780 → 2,150 | 468,097,114 → 262,719,873 |
| Clean poll | 223 → 222 | 1 | 0 | 0 | 0 | 1 | 2 → 0 | 87 → 0 |
| Tracked note edit | 391 → 392 | 9 | 0 | 7 | 1 | 1 | 3 → 2 | 589,274 → 589,231 |
| Unrelated account change | 265 → 263 | 3 | 0 | 2 | 0 | 1 | 1 → 0 | 43 → 0 |
| New nested folder and note | 13,448 → 574 | 2,705 → 23 | 539 → 2 | 2,164 → 19 | 1 | 1 | 1,081 → 5 | 175,673,678 → 946,091 |
| First HTTP 503 | 13,259 → 17 | 2,696 → 1 | 539 → 0 | 2,156 → 0 | 0 | 1 | 1,077 → 0 | 175,253,567 → 0 |
| Next poll at 15 seconds | 13,245 → 0 | 2,696 → 0 | 539 → 0 | 2,156 → 0 | 0 | 1 → 0 | 1,077 → 0 | 175,253,567 → 0 |
| Retry at 30 seconds | — → 17 | — → 1 | — → 0 | — → 0 | — → 0 | — → 1 | — → 0 | — → 0 |
| One folder with 150 notes | 3,544 → 3,575 | 1,059 → 726 | 2 | 906 → 571 | 150 | 1 → 3 | 454 → 118 | 4,267,698 → 1,115,683 |

¹ Changes requests include start-page-token calls. A single number denotes the
same observed count in both runs. A dash marks an unmeasured baseline scenario.

The earlier 1.12.8 comparison recorded 128,842 ms and 6,554 HTTP requests for
initial sync. The updated PR improves total time on this fixture, with more
requests than 1.12.8 because it retains live transfer authorization and validates
the entire projected path after download.

At the reviewed head, the 9,560 metadata requests came from 537 nested folder
listing and validation pairs (four reads per pair), two root reads, and 1,235
note transfers with six reads each. Initial persistence made 4,780 saves. Folders
saved the index and selection state, and each note saved its placeholder identity,
hydration baseline, and selection state. Bounded sibling batches share the
initial root lookup and the separate, fresh post-download ancestor reads.
Each media transfer walks its own current parents after checking the target.
The checkpoint queue groups writes that reach the same checkpoint together and
preserves save ordering. Existing complete notes and unchanged selection state
avoid redundant saves.

These are single simulated runs. Adapter bytes count the serialized records
written to the in-memory metric adapters. Obsidian writes the wider plugin data
store, and actual devices and Google Drive can have different network, quota,
storage and suspension behavior. The note-heavy case demonstrates fewer
requests and saves with roughly the same wall time. A live iOS trial is pending.

## Change-feed content markers, 2026-12-19

The Changes response now includes blob revision IDs and checksums. A matching
revision can skip the revision lookup inside the existing pull path lock, after
checking file identity, hydration, selection and pending uploads. Changed or
incomplete markers, cursor recovery and deferred items use fresh metadata.
Rename validation and transfer authorization retain their existing checks.

The nested-note integration case reduced an unchanged upload echo from five HTTP
requests to one. With the 537-subfolder fixture and the same 15 ms simulated
request latency, an echo used one Changes request, zero metadata/media/listing
requests and zero saves. A clean poll retained the same counts. A tracked edit
retained nine requests including one download. A nested folder-and-note addition
retained 23 requests including two listings and one download. Initial discovery
retained 9,243 requests and 2,150 saves. Request counts are the comparison here.
This run completed initial discovery in 60.5 seconds, and its timing also reflects
host load. Live Google Drive and desktop/iPhone measurements remain pending.
