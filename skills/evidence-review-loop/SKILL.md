---
name: evidence-review-loop
description: >-
  Run the full Evidence-Driven Plugin Bundle Review Loop for a worktree lane:
  GitHub Issue & docs/SPEC.md alignment, `npm run verify`, clean-room sandbox lifecycle,
  independent @verifier cross-audit, PR walkthrough evidence publishing, optional zero-restart
  lane preview, and human-confirmed merge back to latest `main`.
---

# Evidence-Driven Review Loop (`/evidence-review-loop`)

Follow this repeatable 5-stage verification workflow for every meaningful change in a plugin bundle lane:

## Stage 1: Issue & `docs/SPEC.md` Alignment
1. Read `docs/SPEC.md` and the linked GitHub Issue `#N` (via `gh issue view <N>`).
2. Confirm every behavioral change maps directly to the Issue's observable acceptance criteria and stays within the lane's `ownedPaths`.

## Stage 2: Automated Verification Pipeline (Inside Lane Worktree)
1. Run `npm run verify` inside the lane worktree — or run `node kits/evidence-dev-kit/scripts/lane-manager.mjs verify --lane <id>` (recommended for long-running suites that may run asynchronously in the background, guaranteeing the `HEAD` SHA verification receipt is recorded only on genuine exit code `0`).
2. Confirm a passing receipt matching the lane's current `HEAD` commit is recorded (`lane-manager.mjs list`).
3. If any test fails, fix the root cause in implementation — never weaken assertions.

## Stage 3: Independent `@verifier` Cross-Audit
1. Invoke the bundled read-only `verifier` subagent (`invoke_subagent`, `TypeName: "verifier"`), passing:
   - Lane worktree path and base branch (`main`)
   - GitHub Issue `#N` acceptance criteria
   - Lane `ownedPaths`
2. Address every concrete finding, add regression tests, commit, and re-run `npm run verify` until `@verifier` returns `PASS`.

## Stage 4: GitHub PR Walkthrough Evidence & Optional Lane Preview
1. If UI/HTML cards changed, capture and inspect desktop + mobile screenshots with zero console errors.
2. Generate and publish/update the PR walkthrough via:
   ```bash
   node kits/evidence-dev-kit/scripts/lane-manager.mjs prepare-pr --lane <id> --issue <N> --submit
   ```
3. **If the developer explicitly asks to try/preview this lane's behavior before merging**:
   ```bash
   node kits/evidence-dev-kit/scripts/lane-manager.mjs hot-reload use --lane <id>
   ```
   Explicitly inform the developer in chat that hot-reload switched from `main` to `lane:<id>` (branch, Issue `#N`, short SHA) without restarting `agy`.

## Stage 5: Human-Confirmed Sync, Conflict Resolution, Merge & Latest-Main Refresh
1. **Wait for explicit developer approval** before merging.
2. Once approved, sync latest `main` into the lane worktree to catch and resolve any conflicts safely:
   ```bash
   node kits/evidence-dev-kit/scripts/lane-manager.mjs sync-base --lane <id>
   ```
   If conflicts are reported, resolve them inside the lane worktree, commit, and re-run `npm run verify` (and re-audit with `@verifier` if conflict resolution touched logic/security).
3. Execute the approved merge and refresh `main` hot-reload:
   ```bash
   node kits/evidence-dev-kit/scripts/lane-manager.mjs merge --lane <id> --confirm-user-approval --cleanup
   ```
   (Add `--github` when merging via GitHub PR with `gh pr merge`.)
4. Confirm and explicitly notify the developer in chat that the lane is merged, hot-reload has switched back to **latest `main`** (with the new `main` short SHA, rebuilt & synced), and the lane worktree has been cleaned up.
