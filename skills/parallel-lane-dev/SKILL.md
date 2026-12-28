---
name: parallel-lane-dev
description: >-
  Orchestrate multi-agent parallel development using isolated git worktree lanes, file ownership
  leases, Strong GitHub Issue/PR tracking, main-default switchable hot-reload previews, and
  human-confirmed conflict resolution & merging.
  Use when splitting work across multiple agents/terminals, creating or previewing parallel lanes,
  or resolving conflicts and merging approved lanes back into main.
---

# Parallel Worktree Lane Development (`/parallel-lane-dev`)

Use this workflow whenever two or more tasks run concurrently (whether via coordinator + subagents/swarm or multiple parallel `agy` terminals).

## 1. Plan Non-Overlapping Lanes from GitHub Issues
1. Inspect open GitHub Issues (`gh issue list`) and `docs/SPEC.md`.
2. Partition parallel tasks so their `ownedPaths` globs are disjoint. Verify before creating lanes:
   ```bash
   node kits/evidence-dev-kit/scripts/lane-manager.mjs check-overlap --own "src/auth/**,tests/auth/**"
   ```
3. Create one isolated `git worktree` lane + branch per Issue:
   ```bash
   node kits/evidence-dev-kit/scripts/lane-manager.mjs create \
     --lane issue-41-auth --issue 41 --own "src/auth/**,tests/auth/**" --link-node-modules
   node kits/evidence-dev-kit/scripts/lane-manager.mjs create \
     --lane issue-42-search --issue 42 --own "src/search/**,tests/search/**" --link-node-modules
   ```

## 2. Parallel Execution & Mechanical Isolation
- Each worker agent works exclusively inside its assigned lane `worktreePath`:
  - `PreToolUse` (`dev-safety-gate.mjs`) automatically blocks worktree escapes, edits outside `ownedPaths`, edits to files locked by another active lane, force-pushes to `main`, and switching to `main` inside a lane worktree.
  - `PostToolUse` & `Stop` gates isolate dirty/verified state per `(conversationId, worktreeRoot)` and write per-lane `HEAD` SHA verification receipts (use `lane-manager.mjs verify --lane <id>` for long-running/async suites so receipts persist reliably and satisfy the Stop Gate).
  - The developer's primary hot-reload session (`npm run dev` + `npm run dev:agy`) stays pinned to **`main`** so in-flight parallel work never disrupts it.
- Each lane completes `/evidence-review-loop` Stages 1–4 (`npm run verify` → `@verifier` `PASS` → `prepare-pr --submit`).

## 3. On-Demand Zero-Restart Lane Preview (Developer Visible)
- Only when the developer explicitly asks to try a lane's effect before merging:
  ```bash
  node kits/evidence-dev-kit/scripts/lane-manager.mjs hot-reload use --lane <lane-id>
  ```
- This switches `.dev-active-target.json`, rebinds `hot-reload-watch.mjs`, syncs lane plugin assets, hot-swaps `hot-reload-proxy.mjs` without restarting `agy`, and emits an MCP `notifications/message` + terminal banner.
- Always report the transition explicitly to the developer in chat (from `main` → `lane:<id>`, branch, Issue `#N`, short SHA).
- To switch back manually at any time:
  ```bash
  node kits/evidence-dev-kit/scripts/lane-manager.mjs hot-reload use --main
  ```

## 4. Sequential User-Confirmed Merge, Conflict Resolution & Latest-Main Refresh
1. **Wait for explicit developer merge approval** for each lane/PR.
2. Merge approved lanes **one by one**:
   ```bash
   # Step A: Sync latest main into the lane worktree and detect conflicts
   node kits/evidence-dev-kit/scripts/lane-manager.mjs sync-base --lane <lane-id>
   ```
   - If exit code is non-zero (conflicts detected): resolve conflicts inside that lane's worktree, commit the resolution, and re-run `npm run verify` (plus `@verifier` if conflict resolution was non-trivial).
   ```bash
   # Step B: Merge with explicit approval flag, refresh main hot-reload, and clean up
   node kits/evidence-dev-kit/scripts/lane-manager.mjs merge \
     --lane <lane-id> --confirm-user-approval --method squash --cleanup
   ```
   *(Add `--github` to merge via `gh pr merge` and fast-forward local `main`.)*
3. `merge` automatically rebuilds/syncs **latest `main`**, switches hot-reload back to `main` at the new commit SHA, emits visible MCP + terminal notifications, and removes the merged worktree & ownership lease.
4. Always report the merge commit SHA and confirm to the developer that hot-reload is back on latest `main`.
