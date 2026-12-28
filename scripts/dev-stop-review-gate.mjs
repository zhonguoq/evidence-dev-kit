#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listDirtyGateStates } from "./gate-state.mjs";

export function evaluateStopGate(payload) {
  if (payload?.continuationActive) {
    return {};
  }
  if (payload?.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") {
    return {};
  }

  const dirtyEntries = listDirtyGateStates(payload);
  if (dirtyEntries.length === 0) {
    return {};
  }

  const summaries = dirtyEntries.map(({ state }) => {
    const scopeLabel = state.laneId
      ? `lane:${state.laneId}${state.branch ? ` (${state.branch})` : ""}`
      : state.worktreeRoot
        ? `worktree:${state.worktreeRoot}`
        : "workspace";
    const files = Array.isArray(state.modifiedFiles)
      ? state.modifiedFiles.slice(0, 5).join(", ")
      : "code/plugin files";
    return `${scopeLabel}: ${files || "code/plugin files"}`;
  });

  return {
    decision: "continue",
    reason:
      `[evidence-dev-kit Stop Gate] Detected unverified edits (${summaries.join(" | ")}) since the last passing \`npm run verify\`. ` +
      "Before finishing, run `npm run verify` in each modified lane/worktree (typecheck, lint, build, tests, strict plugin validate, and clean-room sandbox E2E), " +
      "run an independent `verifier` subagent audit if behavior/security changed, and update the GitHub PR walkthrough evidence (`lane-manager.mjs prepare-pr`)."
  };
}

function main() {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) {
    process.stdout.write("{}");
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write("{}");
    return;
  }
  process.stdout.write(JSON.stringify(evaluateStopGate(payload)));
}

if (
  process.argv[1] &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
