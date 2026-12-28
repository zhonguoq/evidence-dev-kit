#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getGateStatePath,
  readGateState,
  resolvePayloadWorktreeContext,
  syncLaneVerifyReceipt,
  writeGateStateAtomic
} from "./gate-state.mjs";
import { findLaneByWorktree, getGitContext, readLaneManifest } from "./lane-guard.mjs";

const MASKED_OR_SPOOFED_PATTERN = /(?:^\s*#|\|\|\s*true\b|;\s*true\b)/i;
const GENUINE_VERIFY_SEGMENT =
  /^(?:npm\s+run\s+verify|node\s+(?:[^\s;&|]*\/)?lane-manager\.mjs\s+verify)(?:\s|$)/;

export function isGenuineVerifyCommand(cmd) {
  const trimmed = cmd.trim();
  if (!trimmed || MASKED_OR_SPOOFED_PATTERN.test(trimmed)) {
    return false;
  }
  // Split compound shell commands by && or ; and ensure at least one segment directly invokes
  // `npm run verify` or `node .../lane-manager.mjs verify`
  const segments = trimmed.split(/\s*(?:&&|;)\s*/);
  return segments.some((seg) => GENUINE_VERIFY_SEGMENT.test(seg.trim()));
}

function extractLaneFlagFromVerifyCommand(cmd) {
  const match = /\blane-manager\.mjs\s+verify\b[^\n;&|]*--lane\s+([^\s;&|"']+)/.exec(cmd);
  return match ? match[1] : null;
}

export function indicatesFailureOrIncomplete(payload) {
  if (payload?.error) return true;
  if (typeof payload?.exitCode === "number" && payload.exitCode !== 0) return true;
  const resultText = String(payload?.result ?? payload?.toolResult ?? "");
  if (!resultText) return false;
  if (/Command exited with code (?!0\b)\d+/i.test(resultText)) return true;
  if (/(?:still running|running as a background task|running in the background)/i.test(resultText)) {
    return true;
  }
  return false;
}

export function recordVerifyEvent(payload) {
  if (indicatesFailureOrIncomplete(payload)) return false;
  const cmd = String(payload?.toolCall?.args?.CommandLine ?? payload?.toolCall?.args?.command ?? "");
  if (!isGenuineVerifyCommand(cmd)) {
    return false;
  }

  let gitCtx = resolvePayloadWorktreeContext(payload);
  const explicitLaneId = extractLaneFlagFromVerifyCommand(cmd);
  if (explicitLaneId && gitCtx?.lanesDir) {
    const targetLane = readLaneManifest(gitCtx.lanesDir, explicitLaneId);
    if (targetLane?.worktreePath) {
      const laneGit = getGitContext(targetLane.worktreePath);
      if (laneGit) {
        gitCtx = laneGit;
      }
    }
  }

  const worktreeRoot = gitCtx?.worktreeRoot ?? null;
  const verifiedAt = new Date().toISOString();

  if (gitCtx) {
    syncLaneVerifyReceipt(gitCtx, {
      command: cmd,
      verifiedAt,
      conversationId: payload?.conversationId ?? null
    });
  }

  const statePath = getGateStatePath(payload, { worktreeRoot });
  if (!statePath) return Boolean(gitCtx);

  const state = readGateState(statePath);
  const lane = gitCtx ? findLaneByWorktree(gitCtx.lanesDir, gitCtx.worktreeRoot) : null;

  const nextState = {
    ...state,
    conversationId: payload?.conversationId ?? state.conversationId ?? null,
    worktreeRoot,
    laneId: lane?.laneId ?? state.laneId ?? null,
    branch: gitCtx?.branch ?? state.branch ?? null,
    dirty: false,
    modifiedFiles: [],
    lastVerifiedAt: verifiedAt,
    lastVerifiedCommand: cmd,
    verifiedHeadSha: gitCtx?.headSha ?? null
  };

  writeGateStateAtomic(statePath, nextState);
  return true;
}

function main() {
  const raw = readFileSync(0, "utf8").trim();
  if (raw) {
    try {
      recordVerifyEvent(JSON.parse(raw));
    } catch {
      // Fail open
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
