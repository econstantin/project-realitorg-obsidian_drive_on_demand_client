# Fork development workflow

This repository is a fork. Its `main` branch integrates fixes for use in this fork;
individual fix branches should also be suitable for pull requests to the original
repository.

## Remotes and branch bases

- `origin` refers to this fork.
- `upstream`, when configured, refers to the original repository. Do not assume it
  exists or change remotes without authorization.
- Create each independent fix branch from an up-to-date `upstream/main`, or a
  verified equivalent upstream commit. Do not base it on the fork's `main` once
  that branch contains fork-only changes or other fixes.
- Use the `codex/` branch prefix and a descriptive name, such as
  `codex/fix-hydration-retry`.
- Preserve existing work. Integrate upstream updates into the fork's `main`
  without resetting away fork changes or rewriting shared history.

## Change scope and verification

- Keep one independently reviewable fix per branch and pull request. Avoid stacked
  branches unless a real dependency requires them.
- Include focused regression coverage for bug fixes, and verify the reported
  behavior before changing it when practical.
- Keep intentional product behavior changes, such as automatic upload defaults,
  separate from correctness fixes. State the intended behavior explicitly.
- Keep dependency upgrades separate unless they are required for the fix.
- Run checks appropriate to the change. Available commands are `npm test`,
  `npm run check`, `npm run lint`, and `npm run build`. Report checks that cannot
  run and their blockers.

## Integration and upstream contributions

- Merge reviewed fixes into this fork's `main` so fork builds include them.
- Retain each fix branch until its upstream contribution is resolved. Merging it
  into the fork does not prevent opening a later upstream pull request from it.
- Before opening an upstream pull request, inspect its diff against upstream's
  target branch. Include only the relevant fix and tests, excluding unrelated
  fixes and fork-only documentation or configuration.
- Default new pull requests to draft. Distinguish clearly between pull requests
  targeting this fork and those targeting the original repository.
- Merging source changes does not update an installed plugin. Build and install
  the updated plugin separately when requested.

## Approval boundaries

Proceed with reversible local investigation, edits, and verification within the
requested scope. Obtain explicit approval before committing, pushing, merging,
publishing, deploying, changing shared or external state, or performing destructive
operations, unless that specific action has already been authorized. Preserve
unrelated changes and never include credentials or tokens in commits or output.
