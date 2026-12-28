#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  atomicWriteJson,
  findLaneByWorktree,
  getGitContext,
  resolveNearestRealpath,
  writeVerifyReceipt
} from "./lane-guard.mjs";

const LEGACY_STATE_FILENAME = ".evidence_dev_gate.json";
const SCOPED_STATE_PREFIX = ".evidence_dev_gate.";

export function computeScopeKey(conversationId, worktreeRoot) {
  const realRoot = worktreeRoot ? resolveNearestRealpath(worktreeRoot) : "";
  return createHash("sha256")
    .update(`${conversationId || ""}::${realRoot}`)
    .digest("hex")
    .slice(0, 12);
}

export function resolvePayloadWorktreeContext(payload, candidatePath = "") {
  const candidates = [];
  if (candidatePath) {
    if (payload?.cwd && !candidatePath.startsWith("/")) {
      candidates.push(resolve(payload.cwd, candidatePath));
    }
    candidates.push(candidatePath);
  }
  const toolCwd = payload?.toolCall?.args?.Cwd ?? payload?.toolCall?.args?.cwd;
  if (typeof toolCwd === "string" && toolCwd.trim()) {
    candidates.push(toolCwd.trim());
  }
  if (typeof payload?.cwd === "string" && payload.cwd.trim()) {
    candidates.push(payload.cwd.trim());
  }
  if (typeof payload?.workspacePath === "string" && payload.workspacePath.trim()) {
    candidates.push(payload.workspacePath.trim());
  }

  for (const cand of candidates) {
    const ctx = getGitContext(cand);
    if (ctx) return ctx;
  }
  return null;
}

export function getGateStatePath(payload, { worktreeRoot } = {}) {
  const artifactDir = payload?.artifactDirectoryPath;
  if (!artifactDir || typeof artifactDir !== "string") {
    return null;
  }
  const scratchDir = join(artifactDir, "scratch");
  if (!worktreeRoot) {
    return join(scratchDir, LEGACY_STATE_FILENAME);
  }
  const key = computeScopeKey(payload?.conversationId ?? "", worktreeRoot);
  return join(scratchDir, `${SCOPED_STATE_PREFIX}${key}.json`);
}

export function readGateState(statePath) {
  const fallback = {
    dirty: false,
    modifiedFiles: [],
    lastVerifiedAt: null,
    lastVerifiedCommand: null,
    worktreeRoot: null,
    laneId: null,
    branch: null,
    verifiedHeadSha: null
  };
  if (!statePath || !existsSync(statePath)) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object" ? { ...fallback, ...parsed } : fallback;
  } catch {
    return fallback;
  }
}

export function writeGateStateAtomic(statePath, state) {
  atomicWriteJson(statePath, state);
}

export function listDirtyGateStates(payload) {
  const artifactDir = payload?.artifactDirectoryPath;
  if (!artifactDir || typeof artifactDir !== "string") {
    return [];
  }
  const scratchDir = join(artifactDir, "scratch");
  if (!existsSync(scratchDir)) {
    return [];
  }

  const convId = payload?.conversationId ?? null;
  const entries = readdirSync(scratchDir);
  const dirtyStates = [];

  for (const name of entries) {
    const isGateFile =
      name === LEGACY_STATE_FILENAME || (name.startsWith(SCOPED_STATE_PREFIX) && name.endsWith(".json"));
    if (!isGateFile) continue;

    const fullPath = join(scratchDir, name);
    const state = readGateState(fullPath);
    if (!state.dirty) continue;

    if (convId && state.conversationId && state.conversationId !== convId) {
      continue;
    }

    dirtyStates.push({ statePath: fullPath, state });
  }

  return dirtyStates;
}

export function syncLaneVerifyReceipt(gitCtx, { command, verifiedAt, conversationId = null }) {
  if (!gitCtx || !gitCtx.lanesDir) return null;
  const lane = findLaneByWorktree(gitCtx.lanesDir, gitCtx.worktreeRoot);
  const laneKey = lane ? lane.laneId : "__main__";
  const receipt = {
    laneId: lane ? lane.laneId : null,
    laneKey,
    branch: gitCtx.branch,
    worktreeRoot: gitCtx.worktreeRoot,
    headSha: gitCtx.headSha,
    verifiedAt,
    command,
    conversationId
  };
  writeVerifyReceipt(gitCtx.lanesDir, laneKey, receipt);
  return receipt;
}
