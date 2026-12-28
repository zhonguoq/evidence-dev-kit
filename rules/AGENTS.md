# Evidence-Driven Multi-Agent Plugin Bundle Development Rules

This workspace is a **plugin bundle development repository**, NOT an end-user usage workspace. Follow these invariants on every change:

1. **Strict Dev-vs-Usage Separation**:
   - Keep distributable plugin bundles in a dedicated package folder (e.g., `plugins/<bundle-name>/`), NEVER under `.agents/plugins/` of the development repo itself.
   - `.agents/` in this repository exists solely to load the development & review harness (`evidence-dev-kit`).

2. **Strong GitHub Requirements & Evidence Flow (`SPEC` in Repo, `Issues`/`PR` on GitHub)**:
   - Architecture, invariants, and security boundaries live in `docs/SPEC.md`.
   - Every feature or bug fix maps to a **GitHub Issue (`#N`)** containing observable acceptance criteria (do NOT maintain a monolithic `docs/RTM.md` or growing `walkthrough.md` in the repository).
   - Delivery evidence (`npm run verify` results, `@verifier` audit verdict, changed files, UI screenshots, `Closes #N`) lives in the **GitHub PR** description/comments (`lane-manager.mjs prepare-pr`).

3. **Parallel Worktree Lane Isolation (1 Task / Issue = 1 Worktree + 1 Branch)**:
   - Create an isolated `git worktree` lane via `kits/evidence-dev-kit/scripts/lane-manager.mjs create --lane <id> --issue <N> [--own <globs>]` before parallel implementation.
   - Never develop directly on `main` or edit files outside your assigned worktree or owned paths.
   - Never touch files exclusively locked by another active lane; check overlap first with `lane-manager.mjs check-overlap`.

4. **Main-Default Hot-Reload & Visible Preview Switching**:
   - Hot-reload defaults strictly to **changes merged into `main`**. Unmerged parallel lanes must NOT disrupt the developer's active hot-reload experience.
   - Only when the developer explicitly asks to preview/try a task, switch hot-reload seamlessly via `lane-manager.mjs hot-reload use --lane <id>` (zero restart) and **explicitly report the switch** (previous target -> lane, branch, Issue `#N`, short SHA) in chat.
   - After merge into `main`, ensure hot-reload switches back to **latest `main`** (rebuilt & synced to the new `main` HEAD SHA) and **explicitly notify the developer** in chat.

5. **Test Integrity & Zero Plaintext Secrets**:
   - Never weaken assertions, skip tests (`.skip`, `xit`, `it.todo`), assert on non-existent JSON keys, or mock away the core invariant under test.
   - Never store API keys, cookies (`BDUSS`, `STOKEN`), or OAuth tokens in `plugin.json`, `mcp_config.json`, `hooks.json`, source files, or `.env.example`.

6. **Mandatory 5-Stage Verification & Human-in-the-Loop Merge Gate**:
   - **Stage 1 (Static & Unit/Contract)**: Run `npm run verify` (or `kits/evidence-dev-kit/scripts/lane-manager.mjs verify --lane <id>` for long-running/async suites so the verified `HEAD` SHA receipt persists reliably) inside the lane worktree (`typecheck`, `lint`, `build`, `test`, `agy plugin validate --strict`, and clean-room sandbox E2E).
   - **Stage 2 (Independent Cross-Audit)**: Invoke the bundled read-only `verifier` subagent with `docs/SPEC.md`, Issue `#N` acceptance criteria, lane `ownedPaths`, and branch diff (`git diff main...HEAD`). Fix every concrete defect and add regression tests until `PASS`.
   - **Stage 3 (PR Walkthrough Evidence)**: If UI changed, verify desktop & mobile screenshots with zero console errors; generate/update the PR with full evidence via `lane-manager.mjs prepare-pr`.
   - **Stage 4 (User Merge Confirmation)**: **NEVER auto-merge into `main`**. Present the PR evidence (and offer zero-restart lane preview if helpful) and wait for explicit developer approval.
   - **Stage 5 (Sync, Conflict Resolution, Merge & Latest-Main Refresh)**: After explicit approval, run `lane-manager.mjs sync-base --lane <id>` to detect/resolve conflicts inside the lane worktree, re-run `npm run verify` on the final commit, then run `lane-manager.mjs merge --lane <id> --confirm-user-approval --cleanup` to merge, refresh `main` hot-reload to the latest commit, and clean up the lane.
