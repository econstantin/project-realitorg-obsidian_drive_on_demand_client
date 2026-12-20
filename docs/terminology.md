# App terminology

Use this vocabulary in new and changed UI copy, help, and reviews. English and
French labels should preserve the same distinctions. Internal identifiers can
retain existing names to avoid unnecessary code or saved-state migrations.

## Critique and simplification

The earlier vocabulary exposed implementation details before explaining the
user's goal. Job, operation and task overlapped, as did phase, stage and step.
Reconcile, refresh, discovery and recovery required users to infer what would
happen. “Synced” confused having a device copy with having checked for updates.
“Independent operation” also suggested a separate sync system when it meant
another task in the same app.

Use **task**, **step**, **Drive**, **this device**, and concrete action verbs.
Keep the distinctions that affect data safety, storage, cancellation and status.
Use technical terms inside Technical details and engineering documentation when
they explain a problem precisely. Existing API names and diagnostic field names
remain literal.

## Places and content

| Term | Meaning |
| --- | --- |
| Vault | The Obsidian folder containing this device's notes and attachments. |
| Working folder | The chosen Drive folder paired with the vault. Paths are relative to this folder. “Sync root” and “root mapping” are engineering terms for this boundary. |
| Drive | The connected Google Drive account and its files. Prefer this to “remote”. |
| This device | The current installation's files, settings, connection and saved sync state. Prefer this to “local” in explanatory copy. |
| File / folder | Name the actual kind when known. “Item” means either a file or a folder. |
| Attachment | A vault file used by a note, such as an image or PDF. Its download policy may differ from notes. |
| Google document | A Google-native document. Its vault note links to Drive; that link does not make the document's contents available offline. |

## Tasks and steps

| Use in UI | Meaning / replaces |
| --- | --- |
| Task | One action with an outcome, such as a startup sync or a folder download. Replaces job / operation. |
| Step | One part of a task. Replaces phase / stage. |
| Check Drive changes | Read and apply changes since the previous successful check. The change feed is the underlying mechanism. |
| Scan Drive folders | List folders and file details recursively to find additions. Listing does not itself download file contents; the enclosing sync can download eligible files. Replaces discovery / inventory. |
| Check known items | Check current Drive details for files and folders already tracked by this device. |
| Apply Drive changes | Update the device's view and eligible files after checking Drive. Includes safe handling of moves, removals and content updates. Replaces reconcile. |
| Upload | Send file contents from this device to Drive. Replaces push. |
| Download | Receive file contents from Drive on this device. Replaces pull / hydrate. |
| Download file updates | Check and download changes to files already available on this device. Replaces refresh files. |
| Full Drive check | Rebuild or verify the view of the working folder, then check subsequent changes. Can be required at setup, after a saved-position problem, or during a scheduled check. Replaces recovery in progress headings. |
| Save check progress | Save sync progress on this device. The recovery journal saves completed folders and metadata batches separately from the verified cursor. An interrupted folder or batch can repeat after restart. Technical details can say cursor / checkpoint. |
| Check and repair sync | The existing manual action that sends pending changes, checks names and locations, refreshes contents and checks for additions. Explain its effects alongside the button. It cannot automatically resolve conflicts or guarantee repair of every error. |
| Sync | The overall two-way process. Name the particular check, upload or download when reporting current work. |

Separate tasks can run at the same time and each needs its own steps, counts,
current item, health, estimate and Technical details. Sharing a low-level request
or discovery pass does not make the entire tasks identical. Only an explicit
**Waiting for [task]** relationship can replace the waiting task's progress with
its owner's progress. Keep its own cancel control visible. When it starts its
own next step, restore its full progress. Never infer waiting from card order or
translated titles.

The task that starts shared work is its **owner**. Other callers **join** that
work. These are engineering terms. Cancelling a joining caller must preserve the
owner's work; cancelling the owner can stop the shared work. Always trace the
actual cancellation token and coordinator rather than assuming card identity
determines cancellation scope. Activity state is temporary; retry and sync
checkpoints remain device-local durable state.

## Storage and status

| Term | Meaning |
| --- | --- |
| On Drive only | No selected offline copy on this device. Avoid “Not synced”. |
| Available offline | A device copy is selected for offline use. Avoid “Synced”. It may still have pending uploads, updates or conflicts. |
| Partly available offline | Only part of a folder is selected for offline use. Avoid “Partly synced”. |
| On this device only | The file has no confirmed Drive counterpart. |
| On demand | Download content when needed, subject to the device's download policy. |
| Up to date | No known pending changes after a successful check. Include the check time. This cannot promise that every device or Drive client has finished. |
| Pending changes | Changes waiting to be sent or applied. Preserve them through restart. |
| Conflict | Changes cannot be safely combined or identities are ambiguous. User review is needed; keep the recoverable copies. |
| Free up space | Remove a verified, clean device copy while retaining the Drive original. Replaces eviction / unsync. |
| Delete / move to trash | Remove content at the stated location. Say whether this affects this device, Drive, or both. Never use this as a synonym for freeing space. |
| Waiting for Drive | A request has not finished. A long wait can involve the network, Google access or Drive; do not diagnose “Drive is slow” from elapsed time alone. |
| Paused | Work is waiting for the app or connection to resume. On iOS, expect syncing primarily while Obsidian is active. |
| Retry | Another attempt after failure. “Resumed” means a task continues using saved state, possibly repeating a scan. Backoff is the engineering term for a delay between retries. |

## Progress and diagnostics

- Show the task's steps first, with green checks for completed steps, then one
  progress indicator for its current step. A completed step check describes the
  task; it does not certify that a file is up to date or available offline.
- Counts belong to the current step. During scanning, totals can grow as folders
  are found. Say “found so far”; do not imply a known overall percentage.
- Show measured estimates for the current step only. Say “Time remaining unknown”
  when there is insufficient evidence. Keep elapsed time and last progress visible.
- Technical details should concern the current step: reason for a full check,
  current path, result counts, active request, requested fields, wait duration and
  last response. Clear previous-step results, while retaining in-flight requests.
- Keep diagnostic rows and path lines stable in height. Truncate visually and
  expose full text through title/focus. Preserve expanded details during updates.
- **Metadata** means file details (ID, name, type, parent, revision, size), distinct
  from contents. A **request** is one API call, not a whole task or step.
- A **Drive ID** identifies an item across renames and moves. A **path** is its
  location in the vault. **Ancestry checks** verify the item is inside the working
  folder before transferring contents or making changes.
- A **cursor** is Drive's opaque position in the change feed. A **checkpoint** is
  saved sync progress, including its folder binding. Neither is a backup.
- The **index** maps Drive identities to vault paths. A **baseline** is the last
  accepted file version used to detect edits. A **checksum** fingerprints contents.
- The **outbox** / **ledger** records pending changes and retry work. **Revision
  history** retains earlier file versions subject to retention limits; it does
  not provide automatic merging or atomic updates.

This document is a vocabulary guide, not a claim that every older UI string has
already been migrated. Change wording alongside related UI work, preserving
behavior and exact technical diagnostics.
