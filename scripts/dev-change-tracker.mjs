#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getGateStatePath,
  readGateState,
  resolvePayloadWorktreeContext,
  writeGateStateAtomic
} from "./gate-state.mjs";
import { findLaneByWorktree } from "./lane-guard.mjs";

const TRACKED_PATH_PATTERN = /(?:^|\/)(?:src|plugins|kits|tests|scripts)\//;

export { getGateStatePath };

export function recordEditEvent(payload) {
  if (payload?.error) return false;
  const args = payload?.toolCall?.args ?? {};
  const targetPath = String(args.Path ?? args.path ?? args.TargetFile ?? "");
  if (!targetPath || !TRACKED_PATH_PATTERN.test(targetPath)) {
    return false;
  }

  const gitCtx = resolvePayloadWorktreeContext(payload, targetPath);
  const worktreeRoot = gitCtx?.worktreeRoot ?? null;
  const statePath = getGateStatePath(payload, { worktreeRoot });
  if (!statePath) return false;

  const state = readGateState(statePath);
  const lane = gitCtx ? findLaneByWorktree(gitCtx.lanesDir, gitCtx.worktreeRoot) : null;

  const files = new Set(Array.isArray(state.modifiedFiles) ? state.modifiedFiles : []);
  files.add(targetPath);

  const nextState = {
    ...state,
    conversationId: payload?.conversationId ?? state.conversationId ?? null,
    worktreeRoot,
    laneId: lane?.laneId ?? state.laneId ?? null,
    branch: gitCtx?.branch ?? state.branch ?? null,
    dirty: true,
    modifiedFiles: Array.from(files),
    lastEditedAt: new Date().toISOString()
  };

  writeGateStateAtomic(statePath, nextState);
  return true;
}

function main() {
  const raw = readFileSync(0, "utf8").trim();
  if (raw) {
    try {
      recordEditEvent(JSON.parse(raw));
    } catch {
      // Fail open on hook parsing error
    }
  }
  process.stdout.write("{}");
}

if (
  process.argv[1] &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
