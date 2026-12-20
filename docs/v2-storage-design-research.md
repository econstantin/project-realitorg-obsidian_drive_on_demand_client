# V2 storage and publication research

Research date: 2026-12-20. Design recommendations, not implementation or host qualification.

## Evidence from primary sources

- SQLite transactions provide all-or-nothing database updates, including recovery
  from interruption. Their durability relies on the storage/VFS implementation
  correctly supplying locking and flush behavior. This covers database records,
  not arbitrary vault files or Drive requests. [SQLite atomic commit](https://sqlite.org/atomiccommit.html)
- SQLite WASM persistence has several OPFS implementations with different worker,
  concurrency and deployment restrictions. For example, the traditional OPFS VFS
  needs worker execution and shared-memory deployment support; alternatives have
  different constraints. This documentation establishes candidates to test, not
  compatibility with Obsidian's embedded webviews. [SQLite WASM persistence](https://www.sqlite.org/wasm/doc/trunk/persistence.md)
- Browser storage, including IndexedDB and OPFS, is subject to quotas and eviction
  rules. Persistent storage avoids automatic pressure eviction, but requesting it
  can be denied and explicit clearing remains possible. Browser behavior is not
  proof of a particular Obsidian host's retention guarantees.
  [MDN quotas and eviction](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria),
  [MDN persistent-storage request](https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/persist)
- Obsidian documents `Vault.process()` as atomic text read/modify/write and
  recommends it over separate read/modify calls. Its callback is synchronous;
  after asynchronous work, compare the callback's current text against the earlier
  text before returning a replacement. [Obsidian Vault guide](https://docs.obsidian.md/Plugins/Vault)
- The public API exposes whole-buffer binary reads/writes and text-only
  `process()`. `DataAdapter.writeBinary()` overwrites an existing file.
  `DataAdapter.rename()` documents renaming, without a conditional expected-version
  parameter or a stated power-loss durability guarantee. These interfaces do not
  establish a binary compare-and-replace primitive against external writers.
  [Official API declarations](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts)
- Obsidian's mobile-development guidance distinguishes platform-specific APIs and
  plugins requiring Node.js/Electron. Desktop emulation does not replace checking
  the actual iOS and Android runtime. [Obsidian mobile development](https://docs.obsidian.md/plugins/mobile)

## Recommended design

Keep three distinct storage responsibilities:

1. A transactional, indexed metadata store for identities, baselines, pending
   intent, task state and feed checkpoints. Use bounded row queries for execution
   and UI. Persist content references, never full file contents in task records.
2. Device-local file artifacts for active transfer staging and captured upload
   generations. Exclude these and the metadata store from vault synchronization.
   Validate binding when state is reopened or restored on another device.
3. Explicit recovery artifacts for unresolved conflicts and obligations to retain
   prior content. Give them ownership, byte accounting and a visible retention
   policy. Normal completed download staging is not recovery history.

Use one staging file per active download. A failed partial transfer can be deleted
and restarted; the vault remains untouched. Verify completed content, durably record
an applying task, perform guarded publication, then commit the new baseline and
completion. Only afterward release the staging artifact. If interrupted between
publication and database acknowledgement, reopen and compare actual content to the
intended generation before deciding whether to acknowledge or retry. A conflict
transfers ownership of needed artifacts to recovery instead of deleting them.

Database transactions cannot atomically commit a vault replacement. Model that gap
explicitly rather than claiming exactly-once filesystem/Drive effects. Publish a
durable artifact before committing its reference; remove references before garbage
collecting no-longer-needed artifacts. Reclaim crash leftovers conservatively.

Prefer an established transactional engine over a new custom journal. SQLite is
the first candidate for a bounded platform spike, not a qualified dependency yet.
Test loading, worker/VFS availability, write acknowledgement, termination recovery,
storage pressure, device backup/restore and exclusion from content sync on desktop,
iOS and Android. Do not select an in-memory SQLite implementation that exports the
entire database after each mutation. Do not treat best-effort IndexedDB/OPFS as the
sole durable home of unsent content without validated host retention/recovery.

For text, prototype expected-baseline validation inside `Vault.process()` using
the supported host version. Qualify behavior with an open editor and independent
external writers; the documentation alone does not establish an OS-wide lock.
For binary replacement, require a demonstrated host primitive or preserve both
versions and block the replacement. Atomic rename can prevent torn visibility but
does not by itself prevent overwriting an intervening edit. Whole-buffer public
APIs also mean that genuine bounded streaming requires a separately qualified
transport/storage adapter. Advertise limits honestly and isolate unsupported files.
