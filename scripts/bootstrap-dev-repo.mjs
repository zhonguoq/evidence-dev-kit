#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const kitRoot = resolve(here, "..");
const EXCLUDED_ROOT_ENTRIES = new Set([
  ".agents",
  ".git",
  ".github",
  ".gitignore",
  "docs",
  "tests",
  "node_modules",
  "package.json",
  "dist-release",
  ".DS_Store"
]);

function shouldCopyKitEntry(srcPath) {
  const rel = relative(kitRoot, srcPath);
  if (!rel) return true;
  const topSegment = rel.split(sep)[0];
  return !EXCLUDED_ROOT_ENTRIES.has(topSegment);
}

function main() {
  const targetArg = process.argv[2];
  if (!targetArg || targetArg === "--help" || targetArg === "-h") {
    console.log(
      [
        "Evidence-Driven Plugin Dev Kit (v2.0.0) — Repository Bootstrapper",
        "",
        "Usage:",
        "  node bootstrap-dev-repo.mjs <target-repo-dir>",
        "",
        "Copies kits/evidence-dev-kit into <target-repo-dir>/kits/evidence-dev-kit,",
        "registers it via <target-repo-dir>/.agents/plugins.json, and creates starter",
        "dev-hot-reload.json, docs/SPEC.md, and GitHub Issue/PR evidence templates if missing."
      ].join("\n")
    );
    return;
  }

  const targetRoot = resolve(process.cwd(), targetArg);
  const destKit = resolve(targetRoot, "kits/evidence-dev-kit");
  const agentsDir = resolve(targetRoot, ".agents");
  const docsDir = resolve(targetRoot, "docs");
  const githubDir = resolve(targetRoot, ".github");
  const issueTemplateDir = resolve(githubDir, "ISSUE_TEMPLATE");

  mkdirSync(destKit, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(docsDir, { recursive: true });
  mkdirSync(issueTemplateDir, { recursive: true });

  if (realpathSync(kitRoot) !== realpathSync(destKit)) {
    cpSync(kitRoot, destKit, { recursive: true, force: true, filter: shouldCopyKitEntry });
  }

  const pluginsJsonPath = resolve(agentsDir, "plugins.json");
  if (!existsSync(pluginsJsonPath)) {
    writeFileSync(
      pluginsJsonPath,
      JSON.stringify(
        {
          entries: [{ path: "kits", include_only: ["evidence-dev-kit"] }]
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
  }

  const hotReloadPath = resolve(targetRoot, "dev-hot-reload.json");
  if (!existsSync(hotReloadPath)) {
    const rawName =
      basename(targetRoot)
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "my-plugin";
    writeFileSync(
      hotReloadPath,
      JSON.stringify(
        {
          pluginName: rawName,
          pluginDir: `plugins/${rawName}`,
          sandboxName: `${rawName}-dev-sandbox`,
          sandboxEnvVar: "DEV_HOT_RELOAD_SANDBOX",
          mcpServerKey: "api",
          mcpTargetScript: "scripts/mcp-server.mjs",
          esbuildTargets: [
            {
              label: "mcp-server.mjs",
              entry: "src/index.ts",
              outfile: `plugins/${rawName}/scripts/mcp-server.mjs`
            }
          ],
          watchAssetDirs: [".", "rules", "scripts"],
          mcpEnv: {},
          dataDirEnvVar: "PLUGIN_DATA"
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
  }

  const specPath = resolve(docsDir, "SPEC.md");
  if (!existsSync(specPath)) {
    writeFileSync(
      specPath,
      "# Plugin Bundle Specification & ADR\n\n## 1. Goal\n\n## 2. Architecture Decisions\n\n## 3. Security & Isolation Boundaries\n",
      "utf8"
    );
  }

  const issueTemplatePath = resolve(issueTemplateDir, "requirement.yml");
  if (!existsSync(issueTemplatePath)) {
    writeFileSync(
      issueTemplatePath,
      [
        "name: Requirement / Task",
        "description: Track a requirement or bug fix for parallel lane execution",
        "labels: [requirement]",
        "body:",
        "  - type: textarea",
        "    id: summary",
        "    attributes:",
        "      label: Goal & Context",
        "      description: Explain the desired behavior and reference relevant sections of docs/SPEC.md.",
        "    validations:",
        "      required: true",
        "  - type: textarea",
        "    id: acceptance",
        "    attributes:",
        "      label: Observable Acceptance Criteria",
        "      placeholder: |",
        "        - [ ] Criterion 1 (verifiable via automated test or runtime check)",
        "        - [ ] Criterion 2",
        "    validations:",
        "      required: true",
        "  - type: input",
        "    id: owned_paths",
        "    attributes:",
        "      label: Suggested Owned Paths (for parallel lane isolation)",
        "      placeholder: src/feature/**,tests/feature/**",
        "    validations:",
        "      required: false",
        ""
      ].join("\n"),
      "utf8"
    );
  }

  const prTemplatePath = resolve(githubDir, "PULL_REQUEST_TEMPLATE.md");
  if (!existsSync(prTemplatePath)) {
    writeFileSync(
      prTemplatePath,
      [
        "Closes #",
        "",
        "## Lane Summary",
        "- **Lane ID**: ``",
        "- **Branch**: `` -> `main`",
        "- **Owned Paths**: ``",
        "",
        "## Automated Verification Evidence (`npm run verify`)",
        "- **Command**: `npm run verify`",
        "- **Verified HEAD SHA**: ``",
        "- **Results**: typecheck / lint / build / tests / strict plugin validate / sandbox E2E",
        "",
        "## Independent `@verifier` Cross-Audit",
        "- **Verdict**: `PASS` / `FAIL`",
        "- **Issue Acceptance Criteria Matrix & Findings Resolved**:",
        "",
        "## UI Screenshots (if applicable)",
        "<!-- Attach desktop & mobile viewport screenshots with zero console errors -->",
        "",
        "## Merge Confirmation Gate",
        "- [ ] Developer reviewed PR evidence (and optionally previewed the lane via `lane-manager.mjs hot-reload use --lane <id>`)",
        "- [ ] Developer explicitly approved merging into `main`",
        ""
      ].join("\n"),
      "utf8"
    );
  }

  console.log(`[evidence-dev-kit] Bootstrapped multi-agent evidence-driven dev mode in ${targetRoot}`);
  console.log("  Hot-reload watch (main) : node kits/evidence-dev-kit/scripts/hot-reload-watch.mjs");
  console.log("  Launch isolated agy     : node kits/evidence-dev-kit/scripts/hot-reload-agy.mjs");
  console.log("  Create parallel lane    : node kits/evidence-dev-kit/scripts/lane-manager.mjs create --lane <id> --issue <N> --own <globs>");
  console.log("  Preview lane hot-reload : node kits/evidence-dev-kit/scripts/lane-manager.mjs hot-reload use --lane <id>");
}

main();
