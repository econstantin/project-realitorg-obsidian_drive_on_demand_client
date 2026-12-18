# Agent guidance

## Project intent

Drive on Demand provides automatic two-way sync between an Obsidian vault and one
chosen Google Drive folder on desktop and mobile. This fork aims to be a reliable
alternative to Obsidian Sync, with independent device authentication and on-demand
attachments that limit mobile storage use. Prioritize data preservation and
offline recovery over convenience or transfer speed.

## Design invariants

- Map vault paths relative to the chosen root and discover additions recursively.
  The workflow requires broad Drive OAuth access; enforce current ancestry checks
  for content transfers and mutations. Picker/change-tracking metadata reads may
  extend outside the root. Preserve account, path and root-change checks.
- Use Drive IDs and root identity for remote items; paths are local projections.
  Keep credentials and operational state device-local and preserve account binding.
  Do not copy credentials or sync ledgers between devices as vault content.
- Preserve offline edits and durable retry state across restart. Reject ambiguous
  identities and report conflicts instead of silently overwriting local content.
- Check dirty content, descendants and pending transfers before deletion or
  eviction. Freeing a device copy must retain the verified Drive original.
- Preserve device-specific download policies and mobile storage controls; see
  README. Expect iOS sync primarily while Obsidian is foregrounded.
- Preserve desktop PKCE/state validation and the mobile broker's authentication-only
  boundary. File contents transfer directly between the plugin and Google Drive.
- Preserve recovery history and expose retention limits. Retained revisions do
  not provide atomic media updates or automatic merging; see the reliability doc.

## Fork workflow

- `origin` is this fork; `upstream`, when configured, is the original repository.
  Do not assume `upstream` exists or change remotes without authorization.
- Create independent fix branches from up-to-date `upstream/main` or a verified
  equivalent upstream commit, rather than fork `main` once it contains other
  fixes or fork-only changes. Use descriptive `codex/` branch names.
- Keep one independently reviewable fix per branch/PR. Stack only for a real
  dependency. Separate product/default changes and unrelated dependency upgrades
  from correctness fixes.
- Integrate reviewed fixes into fork `main` without discarding local work or
  rewriting shared history. Retain fix branches until upstream contributions
  are resolved.
- Default PRs to draft and identify the target repository. Before an upstream PR,
  inspect its diff against the target branch; include only the relevant fix/tests,
  excluding unrelated changes and fork-only documentation or configuration.
- Merging does not update installed plugins. Build and install separately when
  requested.

## Verification and approvals

Reproduce bugs when practical and add focused regression coverage. Run appropriate
checks: `npm test`, `npm run check`, `npm run lint`, `npm run build`. Report blocked
checks, and distinguish provider-simulated tests from live device validation.

Proceed with reversible local investigation, edits and verification in scope.
Obtain explicit approval before commits, pushes, merges, publication, deployment,
shared/external changes or destructive operations unless already authorized.
Preserve unrelated changes and never expose credentials or tokens.

## References

- [README](README.md): current behavior and setup.
- [Privacy](PRIVACY.md): data boundaries.
- [Mobile auth/sync design](docs/mobile-sync-plan.md) and
  [sync reliability](docs/sync-reliability.md): decisions and limitations.
  These include historical checkpoints; verify against current code/tests.
- [Enhancement roadmap](docs/enhancement-roadmap.md): proposals, not implemented
  features or authorization to expand a task.
