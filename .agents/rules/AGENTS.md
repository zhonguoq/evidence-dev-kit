@[Evidence-Driven Multi-Agent Plugin Rules](../../rules/AGENTS.md)

---

## Self-Hosting Addendum (`evidence-dev-kit` Repository)

This repository **is** the `evidence-dev-kit` plugin bundle itself (plugin root = repository root). When developing `evidence-dev-kit` using its own `.agents/` harness:

1. **Zero-Dependency Invariant**: Never add `dependencies` or `devDependencies` to `package.json`; all scripts and tests must run using only Node.js `>= 20` built-in modules and standard CLI tools (`git`, optional `gh`/`agy`).
2. **Standalone Proxy Invariant**: `scripts/hot-reload-proxy.mjs` is copied standalone into consumer dev sandboxes as `dev-mcp-proxy.mjs`; it must NEVER import relative `./*.mjs` files (only `node:*` built-ins).
3. **Self-Hosting Packaging Exclusion**: Keep `.agents/` and `docs/` excluded from `scripts/bootstrap-dev-repo.mjs` (`EXCLUDED_ROOT_ENTRIES`) and `.github/workflows/ci.yml` release zips so downstream repos never inherit this repo's internal harness or spec files inside `kits/evidence-dev-kit/`.
4. **Keep `.agents/` Mirror Synced**: Whenever updating root `hooks.json` or `agents/verifier.md`, keep `.agents/hooks.json` and `.agents/agents/verifier.md` synchronized (enforced by `npm run verify`).
5. **Lane Manager Path in This Repo**: Invoke the lane CLI directly via `node scripts/lane-manager.mjs ...` and verify changes via `npm run verify`.
