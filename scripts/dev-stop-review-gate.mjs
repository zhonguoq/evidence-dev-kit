#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listDirtyGateStates } from "./gate-state.mjs";
import { findLaneByWorktree, getGitContext, readVerifyReceipt } from "./lane-guard.mjs";

function isSatisfiedByVerifyReceipt(state) {
  if (!state?.worktreeRoot || !existsSync(state.worktreeRoot)) {
    return false;
  }
  if (!state.lastEditedAt) {
    return false;
  }
  const gitCtx = getGitContext(state.worktreeRoot);
  if (!gitCtx?.lanesDir) return false;

  const lane = state.laneId
    ? { laneId: state.laneId }
    : findLaneByWorktree(gitCtx.lanesDir, gitCtx.worktreeRoot);
  const laneKey = lane?.laneId || "__main__";
  const receipt = readVerifyReceipt(gitCtx.lanesDir, laneKey);
  if (!receipt?.verifiedAt) return false;

  if (gitCtx.headSha && receipt.headSha !== gitCtx.headSha) {
    return false;
  }

  const verifiedMs = Date.parse(receipt.verifiedAt);
  const editedMs = Date.parse(state.lastEditedAt);
  if (!Number.isFinite(verifiedMs) || !Number.isFinite(editedMs)) {
    return false;
  }

  return verifiedMs >= editedMs;
}

export function evaluateStopGate(payload) {
  if (payload?.continuationActive) {
    return {};
  }
  if (payload?.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") {
    return {};
  }

  const dirtyEntries = listDirtyGateStates(payload).filter(
    ({ state }) => !isSatisfiedByVerifyReceipt(state)
  );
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
      "Before finishing, run `npm run verify` (or `lane-manager.mjs verify --lane <id>` for long-running/async suites) in each modified lane/worktree, " +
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
