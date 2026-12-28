# Evidence-Driven Plugin Dev Kit (`evidence-dev-kit`) Specification & ADR

## 1. Goal

Provide a reusable, zero-dependency Google Antigravity (`agy`) development harness for building plugin bundles with:
- Parallel multi-agent execution via isolated `git worktree` lanes and per-task branches.
- Strong GitHub workflow: architecture & invariants in `docs/SPEC.md`, requirements in GitHub Issues (`#N`), delivery walkthrough & audit evidence in GitHub PRs.
- Mechanical lifecycle guardrails (`PreToolUse`, `PostToolUse`, `Stop`) enforcing safety, worktree boundaries, file ownership leases, and genuine verification receipts.
- Main-default zero-restart hot-reload engine with explicit seamless lane preview switching, post-merge refresh back to latest `main`, and developer-visible switch notifications.
- Human-in-the-loop merge confirmation gate before merging any lane into `main`.

## 2. Architecture Decisions (ADR)

### ADR-01: Zero `node_modules` Dependency Policy
All scripts under `scripts/` and tests under `tests/` use only Node.js `>= 20` built-in modules plus system `git` (and optional `gh` / `agy`). When running incremental builds in downstream plugin repos, `esbuild` is resolved dynamically via `createRequire` from the target repo (with fallback to the main repo root for linked worktrees).

### ADR-02: Shared Lane Leases in `<git-common-dir>/evidence-dev-lanes/`
Lane manifests (`<laneId>.json`) and HEAD SHA verification receipts (`<laneId>.verify.json`) are stored inside Git's shared common directory (`git rev-parse --git-common-dir`), never committed to the working tree. Writes use atomic temporary-file renames and an `O_EXCL` lockfile so all worktrees and concurrent hook invocations observe a consistent lease table.

### ADR-03: Main-Default Switchable Hot-Reload via `.dev-active-target.json`
The primary dev sandbox binds to `main` by default so in-flight parallel worktrees never disturb the developer's active `agy` session. Switching preview targets updates `<sandboxRoot>/.dev-active-target.json` atomically; `hot-reload-watch.mjs` dynamically rebinds `esbuild` and asset watchers, while standalone `hot-reload-proxy.mjs` swaps the stdio MCP worker without restarting `agy` and emits standard MCP `notifications/message` switch notices.

### ADR-04: Self-Hosting via `.agents/` Direct Wiring
Because this repository's root is itself the distributable plugin bundle, dogfooding uses `.agents/hooks.json`, `.agents/skills.json`, `.agents/rules/AGENTS.md`, and `.agents/agents/verifier.md` pointing directly at the live workspace sources (working cleanly in both the main repo and worktree lanes). `.agents/` and `docs/` are excluded from `bootstrap-dev-repo.mjs` and release `.zip` packages.

## 3. Security & Isolation Boundaries

- **Path Traversal & Symlink Escape**: `hot-reload-config.mjs` and `dev-safety-gate.mjs` normalize paths through `realpathSync` to reject escapes outside repo/worktree roots.
- **Standalone Proxy**: `scripts/hot-reload-proxy.mjs` is copied standalone into consumer sandboxes and MUST import only `node:*` built-in modules.
- **Plaintext Credential Prevention**: `dev-safety-gate.mjs` denies writing raw cookies/tokens/API keys into `plugin.json`, `mcp_config.json`, `hooks.json`, and `.env.example`.
- **Human-in-the-Loop Merge Gate**: `lane-manager.mjs merge` refuses execution without explicit `--confirm-user-approval`, clean worktrees, up-to-date base ancestry, and a passing `npm run verify` receipt matching the lane's current `HEAD` SHA.
- **Read-Only Sandboxed Auditor**: `@verifier` runs with `commandExecutionPolicy: sandbox` and `inheritMcp: false`.
