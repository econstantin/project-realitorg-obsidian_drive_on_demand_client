# Synthetic sync performance

Run `SYNC_BENCHMARK=1 SYNC_BENCHMARK_LATENCY_MS=15 npx vitest run src/panel/discovery-benchmark.test.ts`.
The fixture has 537 initial folders, 4,848 files (1,235 eligible notes), and then
adds a nested folder and note. It exercises the Changes API scan, scoped Drive
client, discovery, hydration, in-memory vault and local upload sweep. Every HTTP
request incurs a fixed 15 ms delay. The in-memory persistence adapters clone and
count their individual serialized records; actual plugin-wide storage, network,
Google Drive, and iOS execution may behave differently. The fixture has a shallow
initial tree and does not simulate remote quota limits or network errors.

On the 1.12.8 baseline, the initial pass took 128,842 ms, made 6,554 HTTP requests
(538 listings, 4,780 metadata, 1,235 content, 1 Changes API), and performed 6,015
saves totaling 646,079,019 serialized bytes. An unchanged poll took 32,719 ms,
1,614 requests and 2,311 saves (212,615,830 bytes). The poll with a new nested
folder and note took 33,045 ms, 1,623 requests and 2,318 saves (214,254,627 bytes).
These are provider-simulated measurements, not measurements on a device.

With bounded listing and content reads and fewer persistence checkpoints, the
same simulated initial pass took 82,829 ms and 4,780 saves (468,097,114 bytes).
The unchanged poll took 9,195 ms and 1,076 saves (174,696,390 bytes); the
incremental poll took 9,313 ms and 1,082 saves (176,040,248 bytes). HTTP request
counts were unchanged in each case. Timings are single runs, not device results.

A separate 150-note folder case can be run with the same command plus
`-t 'note-heavy folder'`. It took 10,501 ms and 604 saves on the baseline,
versus 2,805 ms and 454 saves with the candidate. Both made 606 HTTP requests.

With change-driven polling, the same 15 ms fixture's unchanged poll took 226 ms,
one Changes API request, and two saves (87 bytes), compared with 9,195 ms,
1,614 requests and 1,076 saves before this change. Startup and a poll with a
reported change still reconcile the full tree (82,918 ms and 9,332 ms in this
run). The local vault is still walked on clean polls to recover missed creates;
unknown local items may require additional Drive requests. Full reconciliation
also runs at least every five minutes while the app is active, and after failures,
root changes, or restarts. Changes are account-wide, so even a change outside the
selected root currently triggers full reconciliation. The change feed's pagination
and final token follow the [Drive changes guide](https://developers.google.com/workspace/drive/api/guides/manage-changes).
