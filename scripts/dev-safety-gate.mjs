#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findLaneByWorktree,
  getGitContext,
  isPathInside,
  listLaneManifests,
  matchesAnyGlob,
  normalizeRelPath,
  readLaneManifest,
  resolveNearestRealpath
} from "./lane-guard.mjs";

const RM_RECURSIVE_FORCE_PREFIX =
  /\brm\s+(?:(?:-[^\s]*r[^\s]*f[^\s]*|-[^\s]*f[^\s]*r[^\s]*|(?:--recursive|-r)\s+(?:--force|-f)|(?:--force|-f)\s+(?:--recursive|-r))(?:\s+-[^\s]+)*)\s+/i;

const DESTRUCTIVE_RM_TARGETS =
  /(?:^|\s)(?:\/(?:\*|\s|$)|~\/?(?:\*|\s|$)|\/Users\/[^/\s]+\/?(?:\*|\s|$)|\$HOME\/?(?:\*|\s|$)|"\$HOME\/?"|\$\{HOME\}\/?(?:\*|\s|$))/;

const DANGEROUS_COMMAND_PATTERNS = [
  {
    name: "sudo_elevation",
    pattern: /(?:^|[;&|]\s*)sudo\s+/i,
    reason: "Blocked sudo privilege escalation in plugin development workspace."
  },
  {
    name: "remote_pipe_shell",
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/i,
    reason: "Blocked piping remote download directly into a shell."
  },
  {
    name: "git_force_push_main",
    pattern:
      /\bgit\s+push\b[^\n;&|]*(?:--force\b|--force-with-lease\b|\s-f\b)[^\n;&|]*(?:\b(?:main|master)\b|$)/i,
    reason: "Blocked force push targeting main/master branch."
  },
  {
    name: "git_force_push_main_rev",
    pattern:
      /\bgit\s+push\b[^\n;&|]*\b(?:main|master)\b[^\n;&|]*(?:--force\b|--force-with-lease\b|\s-f\b)/i,
    reason: "Blocked force push targeting main/master branch."
  }
];

const LANE_CHECKOUT_MAIN_PATTERN =
  /\bgit\s+(?:checkout|switch)\b[^\n;&|]*\s(?:main|master)(?:\s|$|[;&|])/i;

const PROTECTED_WRITE_PATHS = [/(?:^|\/)\.git(?:\/|$)/, /(?:^|\/)\.ssh(?:\/|$)/];

const SENSITIVE_CONFIG_FILES = /(?:plugin\.json|mcp_config\.json|hooks\.json|\.env\.example)$/i;

const SECRET_PATTERNS = [
  /BDUSS\s*=\s*[^\s;,"'&]+/i,
  /STOKEN\s*=\s*[^\s;,"'&]+/i,
  /bdstoken\s*[=:]\s*["']?[A-Za-z0-9._-]{8,}/i,
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /"(?:refresh_token|access_token|api_key|apiKey|bduss|stoken|bdstoken|bgm_pat|client_secret)"\s*:\s*"(?!\[REDACTED\])[^"]{6,}"/i,
  /^\s*(?:export\s+)?(?:TMDB_API_KEY|TMDB_BEARER_TOKEN|BGM_PAT|BAIDU_BDUSS|BAIDU_STOKEN|PAN115_REFRESH_TOKEN|PAN115_ACCESS_TOKEN|PAN115_CLIENT_ID|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET)\s*=\s*(?!\s*(?:#|$))(?!"")[^\s#]{4,}/im
];

function isDestructiveRmCommand(cmd) {
  const match = RM_RECURSIVE_FORCE_PREFIX.exec(cmd);
  if (!match) return false;
  const remainder = cmd.slice(match.index + match[0].length);
  const commandSegment = remainder.split(/[;&|\n]/)[0] ?? "";
  return DESTRUCTIVE_RM_TARGETS.test(commandSegment);
}

function collectStringLeaves(value, acc = []) {
  if (typeof value === "string") {
    acc.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStringLeaves(item, acc);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectStringLeaves(v, acc);
  }
  return acc;
}

const FILE_EDIT_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content"
]);

function resolveCallerDir(payload) {
  const args = payload?.toolCall?.args ?? {};
  const candidates = [args.Cwd, args.cwd, payload?.cwd, payload?.workspacePath];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return "";
}

function resolveActiveLane(gitCtx, explicitLaneId = "") {
  if (!gitCtx?.lanesDir) return null;
  if (explicitLaneId) {
    const byEnv = readLaneManifest(gitCtx.lanesDir, explicitLaneId);
    if (byEnv && byEnv.status === "active") return byEnv;
  }
  const byWt = findLaneByWorktree(gitCtx.lanesDir, gitCtx.worktreeRoot);
  return byWt && byWt.status === "active" ? byWt : null;
}

function evaluateLaneBoundaries(payload, rawFilePath) {
  if (!rawFilePath) return null;

  const callerDir = resolveCallerDir(payload);
  const absTarget = isAbsolute(rawFilePath)
    ? resolve(rawFilePath)
    : callerDir
      ? resolve(callerDir, rawFilePath)
      : null;

  if (!absTarget) return null;

  const realTarget = resolveNearestRealpath(absTarget);

  // Always allow writes inside the conversation's artifact directory
  if (payload?.artifactDirectoryPath && isPathInside(payload.artifactDirectoryPath, realTarget)) {
    return null;
  }

  const callerGit = callerDir ? getGitContext(callerDir) : null;
  const callerLane = callerGit ? resolveActiveLane(callerGit, process.env.DEV_LANE_ID || "") : null;

  // 1. Worktree escape & self-lane ownership whitelist
  if (callerLane && callerLane.worktreePath) {
    const realWorktree = resolveNearestRealpath(callerLane.worktreePath);
    if (!isPathInside(realWorktree, realTarget)) {
      const targetInsideMainRepo =
        callerGit?.mainRepoRoot && isPathInside(callerGit.mainRepoRoot, realTarget);
      const targetInsideAnyLane = callerGit?.lanesDir
        ? listLaneManifests(callerGit.lanesDir).some(
            (l) => l.worktreePath && isPathInside(l.worktreePath, realTarget)
          )
        : false;
      const isNonRepoTempFile =
        isPathInside(tmpdir(), realTarget) && !targetInsideMainRepo && !targetInsideAnyLane;

      if (!isNonRepoTempFile) {
        return {
          decision: "deny",
          reason:
            `[evidence-dev-kit] Blocked worktree escape: active lane "${callerLane.laneId}" ` +
            `(${callerLane.branch}) may only edit files inside ${realWorktree}, not ${rawFilePath}.`
        };
      }
      return null;
    }

    const relInLane = normalizeRelPath(relative(realWorktree, realTarget));
    if (Array.isArray(callerLane.ownedPaths) && callerLane.ownedPaths.length > 0) {
      if (!matchesAnyGlob(callerLane.ownedPaths, relInLane)) {
        return {
          decision: "deny",
          reason:
            `[evidence-dev-kit] Blocked edit outside lane "${callerLane.laneId}" ownedPaths ` +
            `(${callerLane.ownedPaths.join(", ")}): ${relInLane}`
        };
      }
    }
  }

  // 2. Cross-lane exclusive file ownership lock (even from main repo or open lanes)
  const targetGit = getGitContext(absTarget) || callerGit;
  if (targetGit && isPathInside(targetGit.worktreeRoot, realTarget)) {
    const relInTargetRepo = normalizeRelPath(relative(targetGit.worktreeRoot, realTarget));
    const currentLane =
      callerLane || resolveActiveLane(targetGit, process.env.DEV_LANE_ID || "");
    const activeLanes = listLaneManifests(targetGit.lanesDir).filter((l) => l.status === "active");

    for (const other of activeLanes) {
      if (currentLane && other.laneId === currentLane.laneId) continue;
      if (!Array.isArray(other.ownedPaths) || other.ownedPaths.length === 0) continue;
      if (matchesAnyGlob(other.ownedPaths, relInTargetRepo)) {
        return {
          decision: "deny",
          reason:
            `[evidence-dev-kit] Blocked edit to "${relInTargetRepo}": file is exclusively owned ` +
            `by active lane "${other.laneId}" (branch: ${other.branch}, ownedPaths: ${other.ownedPaths.join(", ")}).`
        };
      }
    }
  }

  return null;
}

export function evaluatePreToolUse(payload) {
  const toolName = String(payload?.toolCall?.name ?? "");
  const args = payload?.toolCall?.args ?? {};

  if (toolName === "run_command") {
    const cmd = String(args.CommandLine ?? args.command ?? "");
    if (isDestructiveRmCommand(cmd)) {
      return {
        decision: "deny",
        reason: "[evidence-dev-kit] Blocked destructive recursive deletion targeting root or home directory."
      };
    }
    for (const rule of DANGEROUS_COMMAND_PATTERNS) {
      if (rule.pattern.test(cmd)) {
        return { decision: "deny", reason: `[evidence-dev-kit] ${rule.reason}` };
      }
    }

    const callerDir = resolveCallerDir(payload);
    if (callerDir && LANE_CHECKOUT_MAIN_PATTERN.test(cmd)) {
      const callerGit = getGitContext(callerDir);
      const callerLane = callerGit ? resolveActiveLane(callerGit, process.env.DEV_LANE_ID || "") : null;
      if (callerLane) {
        return {
          decision: "deny",
          reason:
            `[evidence-dev-kit] Blocked switching to main/master inside active lane worktree ` +
            `"${callerLane.laneId}". Use \`lane-manager.mjs\` to sync or merge lanes.`
        };
      }
    }

    return { decision: "allow" };
  }

  if (FILE_EDIT_TOOLS.has(toolName)) {
    const filePath = String(args.Path ?? args.path ?? args.TargetFile ?? "");
    for (const re of PROTECTED_WRITE_PATHS) {
      if (re.test(filePath)) {
        return {
          decision: "deny",
          reason: `[evidence-dev-kit] Blocked direct modification of protected path: ${filePath}`
        };
      }
    }

    const laneDecision = evaluateLaneBoundaries(payload, filePath);
    if (laneDecision) {
      return laneDecision;
    }

    if (SENSITIVE_CONFIG_FILES.test(filePath)) {
      const candidateTexts = collectStringLeaves([
        args.Content,
        args.CodeContent,
        args.Replacement,
        args.ReplacementContent,
        args.Edits,
        args.ReplacementChunks
      ]);
      const joined = candidateTexts.join("\n");
      for (const secretRe of SECRET_PATTERNS) {
        if (secretRe.test(joined)) {
          return {
            decision: "deny",
            reason: `[evidence-dev-kit] Blocked writing plaintext credential pattern into ${filePath}. Use OS Keychain instead.`
          };
        }
      }
    }
  }

  return { decision: "allow" };
}

function main() {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }
  process.stdout.write(JSON.stringify(evaluatePreToolUse(payload)));
}

if (
  process.argv[1] &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
