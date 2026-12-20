# V2 storage and publication host contracts

Qualification date: 2026-12-20. Implementation: `codex/v2-sync-core`.
Results qualify only the stated operation and host. M0 remains open overall.

## Selected desktop implementation

The macOS lab uses SQLite transactions through a descriptor-relative native helper,
with an independent OS owner lock, WAL, synchronous=FULL and fullfsync enabled.
The helper opens the verified directory inode and refuses database symlinks. File
artifacts are separate from metadata; source capture and absent-target publication
use exclusive filesystem CoW clones with independent inodes. Filesystems without
that primitive refuse those operations. Mobile and other desktop OSes are unqualified.

Each binding and the simulated server have separate artifact directories. Startup
collection runs after binding validation under the metadata lease, before observers
or workers exist. Malformed/unsupported artifact references abort indexing and GC;
no bytes are deleted based on partially understood metadata. Completed ordinary
downloads release their artifacts; conflicts, upload generations and history retain
references. Cleanup failures keep durable retry records. No retention pruning of
unpublished or unresolved content is implemented.

## Actual Obsidian evidence

Host: macOS 26.6.2 / Darwin 25.6.0 arm64, Obsidian 1.15.1, Electron 43.8.9,
renderer Node 24.22.1. The selected native helper links SQLite 3.51.0.
The earlier built-in Node SQLite probe reported 3.53.4; that is not the selected backend.
The probe writes generated files under an OS temporary directory, sends no provider
requests and does not read credentials or existing ledgers.

| Contract | Actual result |
| --- | --- |
| Acknowledged SQLite transaction survives authoritative reopen | Passed |
| Foreign binding refused | Passed |
| Helper SIGKILL after staged writes rolls back the incomplete transaction | Passed |
| SQLite page-capacity exhaustion leaves old cursor/baseline intact | Passed; configured SQLite limit, SSD not filled |
| 129 MiB artifact capture, verification and publication | Passed: 135,266,304 bytes, largest observed chunk 65,536 bytes |
| Source changes while snapshot is hashed | Passed: captured generation remains coherent |
| Competing absent-target publications | Passed: exactly one winner |
| Editing the published vault copy cannot mutate retained staging | Passed |
| Existing-file replacement without a qualified external-writer primitive | Refused, original edit retained |

Run from the implementation checkout while Obsidian's CLI is enabled:

```sh
npm run qualify:v2:desktop
```

The script builds the actual adapters/helper and invokes them in the Obsidian
renderer through the CLI targeting `.test-vault-mock`. It uses generated temporary
storage rather than that vault's contents. It prints structured host/results data.
A different Obsidian host version or filesystem must be qualified separately.

## Existing-file replacement failed its external-writer gate

A separate actual `Vault.process()` experiment used generated notes in the disposable
mock vault. An ordinary changed baseline was refused. A distinct OS process then
wrote new bytes after the process callback had received the comparison text and
before the callback returned its replacement: those external bytes were overwritten.
This disproves treating `Vault.process()` as an OS-wide conditional replacement.
The experiment does not qualify all editor behaviors. Existing replacements remain
blocked, with incoming/local versions preserved. Do not weaken this gate to a
preflight hash, plugin lock or atomic rename. The mock lab plugin's enabled state
was restored after the experiment. Temporary CLI access was restored to disabled,
verified through both Settings and the CLI refusal. PATH registration was skipped.

## Automated regression evidence

The native filesystem, SQLite and compiled-plugin suites run only on macOS,
matching the Apple-only helper. Portable core/provider/transport tests remain
available on other hosts; skips do not qualify native behavior there. Native
build and qualification commands explicitly refuse unsupported platforms.

Native filesystem tests cover transaction ownership, abrupt helper death, capacity
rollback, symlink safety, coherent capture, immutable staging, exclusive publication,
startup artifact ownership and an unsupported scan entry beside a healthy note.
Coordinator tests cover capture backpressure/coalescing and durable admission,
stale generation during ID allocation, adoption cleanup, first-pass restart,
ancestor/name ambiguity, owner/joiner cancellation and completed-work recovery.
The compiled-plugin test covers same-root settings retries without epoch resets.
Provider range and resumable-upload tests simulate Google HTTP responses, including
server-offset probes; they are not live Google upload qualification. The desktop
HTTP transport enforces the requested byte budget during reception, refuses
oversized advertised/chunked responses, cancels active requests and never follows
authenticated redirects. Its seven regression cases use actual Node streams with
a simulated HTTPS connection. TLS/proxy interoperability and live Google transport
remain unqualified; normal Node certificate verification is enabled.

The local-capture owner is independent of the shared RemoteChangeSync-equivalent
V2 run: admission markers survive restart and owner cancellation. One capture slot
coalesces path events; durable jobs own transferred generations. Live captures are
not joined by startup retry wiring, avoiding a cycle with executor publication.
Activity/subscriber snapshots share counters from durable state. This does not
claim complete native Activity/sidebar UI qualification.

Final checkout validation: `npm test` passed 1,014 tests (3 existing benchmark
skips), including 136 V2 tests. `npm run check`, `npm run build` and
`npm run build:v2` passed. `npm run lint` completed with zero errors and ten
pre-existing warnings. No updated bundle was installed. The final repeatable
actual-Obsidian run returned all positive results in the table above, including
SQLite 3.51.0 and 135,266,304 artifact bytes with 65,536-byte maximum chunks.

## Open gates and preserved state

- Existing nonempty lab journals require a separately verified importer. SQLite
  initialization refuses them even if an empty database already exists. No epoch
  reset, live journal migration, installed-plugin replacement or Drive mutation was
  performed in this increment. The old format remains only for compatibility tests.
- The desktop lab state directory is excluded from this plugin's content sync and
  device-bound. Private app-storage placement, backup/restore, other vault-sync
  mechanisms, suspension and abrupt whole-app termination still require qualification.
- iOS and Android have no actual-host result. A USB-paired iPhone alone does not
  permit arbitrary control of its Obsidian installation. Use a separate disposable
  vault and qualify its actual runtime/storage separately.
- Live Google resumable/range transfers, remote revision retention/quota handling,
  replacement protection and production migration remain release gates.
- Power-loss behavior of the actual storage hardware was not exercised. No passing
  simulated or process-level test is presented as a power-cut guarantee.
