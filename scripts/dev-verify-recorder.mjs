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

const MASKED_OR_SPOOFED_PATTERN = /(?:^\s*#|\|\||;|\|(?!\|)|(?<!&)&\s*(?!&)|\n|`|\$\()/;
const NPM_VERIFY_SEGMENT = /^npm\s+run\s+verify(?:\s|$)/;
const LANE_VERIFY_SEGMENT = /^node\s+(?:[^\s;&|]*\/)?lane-manager\.mjs\s+verify(?:\s|$)/;

function findMatchedVerifySegment(cmd) {
  const trimmed = String(cmd || "").trim();
  if (!trimmed || MASKED_OR_SPOOFED_PATTERN.test(trimmed)) {
    return null;
  }
  // Only allow `&&` chaining so overall exit code 0 guarantees the verify segment itself exited 0
  const segments = trimmed.split(/\s*&&\s*/);
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (LANE_VERIFY_SEGMENT.test(seg)) {
      return { kind: "lane-manager", segment: seg };
    }
    if (NPM_VERIFY_SEGMENT.test(seg)) {
      return { kind: "npm", segment: seg };
    }
  }
  return null;
}

export function isGenuineVerifyCommand(cmd) {
  return Boolean(findMatchedVerifySegment(cmd));
}

function extractLaneFlagFromSegment(segment) {
  const hasLaneFlag = /(?:^|\s)--lane(?:=|\s|$)/.test(segment);
  if (!hasLaneFlag) {
    return { present: false, laneId: null };
  }
  const match = /(?:^|\s)--lane(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s;&|"']+))/.exec(segment);
  const raw = match ? (match[1] ?? match[2] ?? match[3] ?? "") : "";
  if (!raw || raw.startsWith("--")) {
    return { present: true, laneId: null };
  }
  return { present: true, laneId: raw };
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
  const matched = findMatchedVerifySegment(cmd);
  if (!matched) {
    return false;
  }

  let gitCtx = resolvePayloadWorktreeContext(payload);
  if (matched.kind === "lane-manager") {
    const laneArg = extractLaneFlagFromSegment(matched.segment);
    if (laneArg.present) {
      // Fail closed if --lane was supplied but cannot be resolved to a valid lane worktree
      if (!laneArg.laneId || !gitCtx?.lanesDir) {
        return false;
      }
      const targetLane = readLaneManifest(gitCtx.lanesDir, laneArg.laneId);
      if (!targetLane?.worktreePath) {
        return false;
      }
      const laneGit = getGitContext(targetLane.worktreePath);
      if (!laneGit) {
        return false;
      }
      gitCtx = laneGit;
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
