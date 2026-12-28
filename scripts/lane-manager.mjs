#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { syncLaneVerifyReceipt } from "./gate-state.mjs";
import { DEFAULT_CONFIG_FILENAME } from "./hot-reload-config.mjs";
import {
  formatSwitchBanner,
  formatTargetLabel,
  getHotReloadStatus,
  switchHotReloadTarget
} from "./hot-reload-target.mjs";
import {
  deleteLaneManifest,
  findOverlappingLanes,
  getGitContext,
  isSafeLaneId,
  listLaneManifests,
  matchesAnyGlob,
  parseOwnedPathsInput,
  readLaneManifest,
  readVerifyReceipt,
  resolveNearestRealpath,
  runGit,
  withLanesLock,
  writeLaneManifest
} from "./lane-guard.mjs";

function requireGitContext(repoRoot) {
  const ctx = getGitContext(repoRoot);
  if (!ctx) {
    throw new Error(`Not inside a git repository: ${repoRoot}`);
  }
  return ctx;
}

function hasHotReloadConfig(mainRepoRoot, configPath) {
  const p = configPath ? resolve(mainRepoRoot, configPath) : resolve(mainRepoRoot, DEFAULT_CONFIG_FILENAME);
  return existsSync(p);
}

function resolveDefaultBaseBranch(mainRepoRoot, preferred) {
  if (preferred) return preferred;
  const mainCheck = runGit(["show-ref", "--verify", "--quiet", "refs/heads/main"], mainRepoRoot);
  if (mainCheck.ok) return "main";
  const ctx = getGitContext(mainRepoRoot);
  return ctx?.branch || "main";
}

function parseIssueNumber(val) {
  if (val === undefined || val === null || val === "") return null;
  const num = Number(String(val).replace(/^#/, ""));
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Invalid issue number: ${val}`);
  }
  return num;
}

export function createLane({
  repoRoot = process.cwd(),
  laneId,
  issueNumber = null,
  baseBranch,
  branch,
  ownedPaths = [],
  allowOverlap = false,
  worktreeRoot,
  linkNodeModules = false
} = {}) {
  if (!isSafeLaneId(laneId)) {
    throw new Error(`Invalid laneId "${laneId}": use alphanumeric, dot, underscore, or hyphen only`);
  }

  const gitCtx = requireGitContext(repoRoot);
  const mainRepoRoot = gitCtx.mainRepoRoot;
  const lanesDir = gitCtx.lanesDir;
  const parsedIssue = parseIssueNumber(issueNumber);
  const parsedOwned = parseOwnedPathsInput(ownedPaths);
  const effectiveBase = resolveDefaultBaseBranch(mainRepoRoot, baseBranch);
  const effectiveBranch = branch || `lane/${laneId}`;

  const baseWorktreeContainer = resolve(
    worktreeRoot ||
      process.env.DEV_WORKTREE_ROOT ||
      join(dirname(mainRepoRoot), ".worktrees", basename(mainRepoRoot))
  );
  const targetWorktreePath = resolve(baseWorktreeContainer, laneId);

  return withLanesLock(lanesDir, () => {
    const existing = listLaneManifests(lanesDir);
    if (existing.some((l) => l.laneId === laneId && l.status !== "removed")) {
      throw new Error(`Lane "${laneId}" already exists. Remove it first or choose another laneId.`);
    }

    if (!allowOverlap && parsedOwned.length > 0) {
      const conflicts = findOverlappingLanes(existing, parsedOwned, laneId);
      if (conflicts.length > 0) {
        const detail = conflicts
          .map((c) => `"${c.candidatePattern}" overlaps lane "${c.laneId}" (${c.existingPattern})`)
          .join("; ");
        throw new Error(`Owned path overlap detected: ${detail}`);
      }
    }

    if (existsSync(targetWorktreePath)) {
      throw new Error(`Target worktree path already exists: ${targetWorktreePath}`);
    }

    mkdirSync(dirname(targetWorktreePath), { recursive: true });
    const addRes = runGit(
      ["worktree", "add", "-b", effectiveBranch, targetWorktreePath, effectiveBase],
      mainRepoRoot
    );
    if (!addRes.ok) {
      throw new Error(`git worktree add failed: ${addRes.stderr || addRes.stdout}`);
    }

    const realWorktreePath = resolveNearestRealpath(targetWorktreePath);
    if (linkNodeModules) {
      const mainNodeModules = join(mainRepoRoot, "node_modules");
      const wtNodeModules = join(realWorktreePath, "node_modules");
      if (existsSync(mainNodeModules) && !existsSync(wtNodeModules)) {
        symlinkSync(mainNodeModules, wtNodeModules, "dir");
      }
    }

    const now = new Date().toISOString();
    const manifest = {
      version: 1,
      laneId,
      issueNumber: parsedIssue,
      branch: effectiveBranch,
      baseBranch: effectiveBase,
      worktreePath: realWorktreePath,
      ownedPaths: parsedOwned,
      status: "active",
      prNumber: null,
      createdAt: now,
      updatedAt: now
    };
    writeLaneManifest(lanesDir, manifest);
    return { manifest, worktreePath: realWorktreePath, branch: effectiveBranch, baseBranch: effectiveBase };
  });
}

export function listLanes({ repoRoot = process.cwd(), sandboxRoot, configPath } = {}) {
  const gitCtx = requireGitContext(repoRoot);
  const manifests = listLaneManifests(gitCtx.lanesDir);

  let activeHotReloadLaneId = null;
  let hotReloadStatus = null;
  if (hasHotReloadConfig(gitCtx.mainRepoRoot, configPath)) {
    try {
      hotReloadStatus = getHotReloadStatus({
        repoRoot: gitCtx.mainRepoRoot,
        sandboxRoot,
        configPath
      });
      if (hotReloadStatus.activeTarget?.mode === "lane") {
        activeHotReloadLaneId = hotReloadStatus.activeTarget.laneId;
      }
    } catch {
      // Optional hot-reload status
    }
  }

  const lanes = manifests.map((lane) => {
    const worktreeExists = Boolean(lane.worktreePath && existsSync(lane.worktreePath));
    const wtGit = worktreeExists ? getGitContext(lane.worktreePath) : null;
    const receipt = readVerifyReceipt(gitCtx.lanesDir, lane.laneId);
    const verifiedForCurrentHead = Boolean(
      receipt?.headSha && wtGit?.headSha && receipt.headSha === wtGit.headSha
    );

    return {
      ...lane,
      worktreeExists,
      currentHeadSha: wtGit?.headSha || null,
      verifyReceipt: receipt,
      verifiedForCurrentHead,
      isActiveHotReload: activeHotReloadLaneId === lane.laneId
    };
  });

  return {
    mainRepoRoot: gitCtx.mainRepoRoot,
    lanesDir: gitCtx.lanesDir,
    hotReloadStatus,
    lanes
  };
}

export function checkOverlap({ repoRoot = process.cwd(), ownedPaths = [], excludeLaneId = null } = {}) {
  const gitCtx = requireGitContext(repoRoot);
  const parsed = parseOwnedPathsInput(ownedPaths);
  const existing = listLaneManifests(gitCtx.lanesDir);
  const conflicts = findOverlappingLanes(existing, parsed, excludeLaneId);
  return {
    ok: conflicts.length === 0,
    ownedPaths: parsed,
    conflicts
  };
}

export function syncBase({
  repoRoot = process.cwd(),
  laneId,
  strategy = "merge",
  fetch = true
} = {}) {
  const gitCtx = requireGitContext(repoRoot);
  const lane = readLaneManifest(gitCtx.lanesDir, laneId);
  if (!lane) throw new Error(`Lane "${laneId}" not found.`);
  if (!lane.worktreePath || !existsSync(lane.worktreePath)) {
    throw new Error(`Worktree for lane "${laneId}" not found at ${lane.worktreePath}`);
  }

  const dirtyRes = runGit(["status", "--porcelain"], lane.worktreePath);
  if (dirtyRes.ok && dirtyRes.stdout.length > 0) {
    throw new Error(
      `Lane "${laneId}" worktree has uncommitted changes. Commit or stash them before syncing base.`
    );
  }

  let targetRef = lane.baseBranch || "main";
  if (fetch) {
    const remoteCheck = runGit(["remote", "get-url", "origin"], lane.worktreePath);
    if (remoteCheck.ok) {
      const fetchRes = runGit(["fetch", "origin", targetRef], lane.worktreePath);
      if (fetchRes.ok) {
        const remoteRef = `origin/${targetRef}`;
        const hasRemoteRef = runGit(["rev-parse", "--verify", remoteRef], lane.worktreePath);
        if (hasRemoteRef.ok) {
          // Only fast-forward to origin/<base> if origin/<base> is ahead of or equal to local <base>
          const localAhead = runGit(
            ["rev-list", "--count", `${remoteRef}..${targetRef}`],
            lane.worktreePath
          );
          if (localAhead.ok && Number(localAhead.stdout) === 0) {
            targetRef = remoteRef;
          }
        }
      }
    }
  }

  const syncArgs =
    strategy === "rebase"
      ? ["rebase", targetRef]
      : ["merge", "--no-edit", targetRef];
  const syncRes = runGit(syncArgs, lane.worktreePath);

  if (!syncRes.ok) {
    const conflictRes = runGit(["diff", "--name-only", "--diff-filter=U"], lane.worktreePath);
    const conflictFiles = conflictRes.ok && conflictRes.stdout
      ? conflictRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean)
      : [];
    return {
      ok: false,
      laneId,
      strategy,
      targetRef,
      worktreePath: lane.worktreePath,
      hasConflicts: conflictFiles.length > 0,
      conflictFiles,
      stderr: syncRes.stderr || syncRes.stdout
    };
  }

  const updatedGit = getGitContext(lane.worktreePath);
  return {
    ok: true,
    laneId,
    strategy,
    targetRef,
    worktreePath: lane.worktreePath,
    hasConflicts: false,
    conflictFiles: [],
    headSha: updatedGit?.headSha || null
  };
}

export function preparePr({
  repoRoot = process.cwd(),
  laneId,
  issueNumber,
  auditSummary = "",
  auditFile = "",
  title = "",
  submit = false
} = {}) {
  const gitCtx = requireGitContext(repoRoot);
  const lane = readLaneManifest(gitCtx.lanesDir, laneId);
  if (!lane) throw new Error(`Lane "${laneId}" not found.`);
  if (!lane.worktreePath || !existsSync(lane.worktreePath)) {
    throw new Error(`Worktree for lane "${laneId}" not found at ${lane.worktreePath}`);
  }

  const wtGit = getGitContext(lane.worktreePath);
  const effectiveIssue = parseIssueNumber(issueNumber) ?? lane.issueNumber ?? null;
  const baseBranch = lane.baseBranch || "main";
  const receipt = readVerifyReceipt(gitCtx.lanesDir, lane.laneId);
  const verifiedForHead = Boolean(
    receipt?.headSha && wtGit?.headSha && receipt.headSha === wtGit.headSha
  );

  const diffStatRes = runGit(["diff", "--stat", `${baseBranch}...HEAD`], lane.worktreePath);
  const diffFilesRes = runGit(["diff", "--name-only", `${baseBranch}...HEAD`], lane.worktreePath);
  const changedFiles = diffFilesRes.ok && diffFilesRes.stdout
    ? diffFilesRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean)
    : [];

  const ownedPaths = Array.isArray(lane.ownedPaths) ? lane.ownedPaths : [];
  const outsideOwned =
    ownedPaths.length > 0
      ? changedFiles.filter((f) => !matchesAnyGlob(ownedPaths, f))
      : [];

  let auditContent = auditSummary;
  if (!auditContent && auditFile && existsSync(auditFile)) {
    auditContent = readFileSync(auditFile, "utf8").trim();
  }
  if (!auditContent) {
    auditContent = "_Pending: paste read-only `@verifier` subagent PASS verdict & Issue criteria table here._";
  }

  const prTitle =
    title ||
    (effectiveIssue ? `feat(#${effectiveIssue}): ${lane.laneId}` : `feat: ${lane.laneId}`);

  const bodyLines = [
    ...(effectiveIssue ? [`Closes #${effectiveIssue}`, ""] : []),
    "## Lane Summary",
    `- **Lane ID**: \`${lane.laneId}\``,
    `- **Branch**: \`${lane.branch}\` -> \`${baseBranch}\``,
    `- **HEAD Commit**: \`${wtGit?.headSha ? wtGit.headSha.slice(0, 7) : "unknown"}\``,
    `- **Owned Paths**: ${ownedPaths.length > 0 ? ownedPaths.map((p) => `\`${p}\``).join(", ") : "_open (worktree + cross-lane lock)_"}`,
    ...(outsideOwned.length > 0
      ? [`- **WARNING — Files outside ownedPaths**: ${outsideOwned.map((f) => `\`${f}\``).join(", ")}`]
      : []),
    "",
    "## Automated Verification Evidence (`npm run verify`)",
    `- **Verified for Current HEAD**: ${verifiedForHead ? "YES" : "NO — run `npm run verify` on latest commit before merge"}`,
    ...(receipt
      ? [
          `- **Command**: \`${receipt.command}\``,
          `- **Verified At**: \`${receipt.verifiedAt}\``,
          `- **Verified SHA**: \`${receipt.headSha ? receipt.headSha.slice(0, 7) : "unknown"}\``
        ]
      : ["- **Receipt**: None recorded yet"]),
    "",
    "## Changed Files",
    "```text",
    diffStatRes.ok && diffStatRes.stdout ? diffStatRes.stdout : "(no diff against base branch yet)",
    "```",
    "",
    "## Independent `@verifier` Cross-Audit",
    auditContent,
    "",
    "## Merge Confirmation Gate",
    "- [ ] Developer reviewed PR evidence (and optionally previewed via `lane-manager.mjs hot-reload use --lane " +
      lane.laneId +
      "`)",
    "- [ ] Developer explicitly approved merging into `" + baseBranch + "`",
    ""
  ];

  const body = bodyLines.join("\n");
  let prUrl = null;

  if (submit) {
    const pushRes = runGit(["push", "-u", "origin", lane.branch], lane.worktreePath);
    if (!pushRes.ok) {
      throw new Error(`git push failed: ${pushRes.stderr || pushRes.stdout}`);
    }
    try {
      prUrl = execFileSync(
        "gh",
        ["pr", "create", "--base", baseBranch, "--head", lane.branch, "--title", prTitle, "--body", body],
        { cwd: lane.worktreePath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
      ).trim();
    } catch {
      // PR may already exist; update its body
      prUrl = execFileSync(
        "gh",
        ["pr", "edit", lane.branch, "--title", prTitle, "--body", body],
        { cwd: lane.worktreePath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
      ).trim();
    }
  }

  return {
    laneId: lane.laneId,
    branch: lane.branch,
    baseBranch,
    issueNumber: effectiveIssue,
    verifiedForHead,
    changedFiles,
    outsideOwned,
    title: prTitle,
    body,
    prUrl
  };
}

export async function mergeLane({
  repoRoot = process.cwd(),
  laneId,
  confirmUserApproval = false,
  method = "squash",
  useGithub = false,
  cleanup = false,
  sandboxRoot,
  configPath,
  commitMessage = ""
} = {}) {
  if (!confirmUserApproval) {
    throw new Error(
      `Refused to merge lane "${laneId}": explicit developer approval is required (--confirm-user-approval).`
    );
  }
  if (!["squash", "merge", "rebase"].includes(method)) {
    throw new Error(`Invalid merge method "${method}": expected squash, merge, or rebase.`);
  }

  const gitCtx = requireGitContext(repoRoot);
  const mainRepoRoot = gitCtx.mainRepoRoot;
  const lanesDir = gitCtx.lanesDir;
  const lane = readLaneManifest(lanesDir, laneId);
  if (!lane) throw new Error(`Lane "${laneId}" not found.`);
  if (!lane.worktreePath || !existsSync(lane.worktreePath)) {
    throw new Error(`Worktree for lane "${laneId}" not found at ${lane.worktreePath}`);
  }

  // Ensure lane worktree is clean and conflict-free
  const laneStatus = runGit(["status", "--porcelain"], lane.worktreePath);
  if (laneStatus.ok && laneStatus.stdout.length > 0) {
    throw new Error(`Lane "${laneId}" worktree has uncommitted changes. Commit or clean before merging.`);
  }
  const laneConflicts = runGit(["diff", "--name-only", "--diff-filter=U"], lane.worktreePath);
  if (laneConflicts.ok && laneConflicts.stdout.length > 0) {
    throw new Error(`Lane "${laneId}" still has unresolved merge conflicts:\n${laneConflicts.stdout}`);
  }

  const laneGit = getGitContext(lane.worktreePath);
  const receipt = readVerifyReceipt(lanesDir, lane.laneId);
  if (!receipt || !receipt.headSha || receipt.headSha !== laneGit?.headSha) {
    throw new Error(
      `Refused to merge lane "${laneId}": current HEAD (${laneGit?.headSha?.slice(0, 7) || "unknown"}) ` +
        `has no passing \`npm run verify\` receipt (last verified: ${receipt?.headSha?.slice(0, 7) || "none"}).`
    );
  }

  const baseBranch = lane.baseBranch || "main";
  const ancestorCheck = runGit(["merge-base", "--is-ancestor", baseBranch, "HEAD"], lane.worktreePath);
  if (!ancestorCheck.ok) {
    throw new Error(
      `Lane "${laneId}" is behind "${baseBranch}". Run \`lane-manager.mjs sync-base --lane ${laneId}\`, ` +
        "resolve any conflicts, re-run `npm run verify`, and then retry merge."
    );
  }

  const mainDirty = runGit(["status", "--porcelain"], mainRepoRoot);
  if (mainDirty.ok && mainDirty.stdout.length > 0) {
    throw new Error(`Main repository at ${mainRepoRoot} has uncommitted changes; clean it before merging.`);
  }

  const effectiveMessage =
    commitMessage ||
    (lane.issueNumber
      ? `feat: merge ${lane.laneId} (Closes #${lane.issueNumber})`
      : `feat: merge ${lane.laneId}`);

  if (useGithub) {
    const ghMethodFlag = method === "squash" ? "--squash" : method === "rebase" ? "--rebase" : "--merge";
    execFileSync("gh", ["pr", "merge", lane.branch, ghMethodFlag], {
      cwd: lane.worktreePath,
      stdio: "inherit"
    });
    const mainCtx = getGitContext(mainRepoRoot);
    if (mainCtx?.branch === baseBranch) {
      const pullRes = runGit(["pull", "--ff-only", "origin", baseBranch], mainRepoRoot);
      if (!pullRes.ok) {
        throw new Error(`Merged on GitHub, but failed to fast-forward local ${baseBranch}: ${pullRes.stderr}`);
      }
    }
  } else {
    const mainCtx = getGitContext(mainRepoRoot);
    if (mainCtx?.branch !== baseBranch) {
      const switchRes = runGit(["checkout", baseBranch], mainRepoRoot);
      if (!switchRes.ok) {
        throw new Error(`Failed to checkout base branch "${baseBranch}" in main repo: ${switchRes.stderr}`);
      }
    }

    if (method === "squash") {
      const sqRes = runGit(["merge", "--squash", lane.branch], mainRepoRoot);
      if (!sqRes.ok) {
        runGit(["merge", "--abort"], mainRepoRoot);
        runGit(["reset", "--hard", "HEAD"], mainRepoRoot);
        throw new Error(`Squash merge failed (resolve via sync-base first): ${sqRes.stderr || sqRes.stdout}`);
      }
      const stagedCheck = runGit(["diff", "--cached", "--quiet"], mainRepoRoot);
      if (!stagedCheck.ok) {
        const commitRes = runGit(["commit", "-m", effectiveMessage], mainRepoRoot);
        if (!commitRes.ok) {
          throw new Error(`Failed to commit squash merge: ${commitRes.stderr || commitRes.stdout}`);
        }
      }
    } else if (method === "merge") {
      const mRes = runGit(["merge", "--no-ff", "-m", effectiveMessage, lane.branch], mainRepoRoot);
      if (!mRes.ok) {
        runGit(["merge", "--abort"], mainRepoRoot);
        throw new Error(`Merge failed (resolve via sync-base first): ${mRes.stderr || mRes.stdout}`);
      }
    } else {
      const ffRes = runGit(["merge", "--ff-only", lane.branch], mainRepoRoot);
      if (!ffRes.ok) {
        throw new Error(`Fast-forward merge failed (rebase via sync-base first): ${ffRes.stderr || ffRes.stdout}`);
      }
    }
  }

  const newMainGit = getGitContext(mainRepoRoot);
  const mergedCommitSha = newMainGit?.headSha || null;

  withLanesLock(lanesDir, () => {
    const fresh = readLaneManifest(lanesDir, laneId) || lane;
    writeLaneManifest(lanesDir, {
      ...fresh,
      status: "merged",
      mergedAt: new Date().toISOString(),
      mergedCommitSha,
      updatedAt: new Date().toISOString()
    });
  });

  // Always refresh & switch hot-reload back to latest main so the developer immediately gets merged code
  let hotReloadSwitch = null;
  if (hasHotReloadConfig(mainRepoRoot, configPath)) {
    hotReloadSwitch = await switchHotReloadTarget({
      repoRoot: mainRepoRoot,
      mode: "main",
      sandboxRoot,
      configPath,
      forceRebuild: true,
      reason: `Merged lane ${laneId} into ${baseBranch} (${mergedCommitSha ? mergedCommitSha.slice(0, 7) : "latest"}); switched hot-reload to latest ${baseBranch}`
    });
  }

  let cleanedUp = false;
  if (cleanup) {
    await removeLane({
      repoRoot: mainRepoRoot,
      laneId,
      force: true,
      sandboxRoot,
      configPath,
      skipHotReloadReset: true
    });
    cleanedUp = true;
  }

  return {
    ok: true,
    laneId,
    baseBranch,
    method,
    mergedCommitSha,
    hotReloadSwitch,
    cleanedUp
  };
}

export async function removeLane({
  repoRoot = process.cwd(),
  laneId,
  force = false,
  sandboxRoot,
  configPath,
  skipHotReloadReset = false
} = {}) {
  const gitCtx = requireGitContext(repoRoot);
  const mainRepoRoot = gitCtx.mainRepoRoot;
  const lanesDir = gitCtx.lanesDir;
  const lane = readLaneManifest(lanesDir, laneId);
  if (!lane) {
    throw new Error(`Lane "${laneId}" not found.`);
  }

  let hotReloadSwitch = null;
  if (!skipHotReloadReset && hasHotReloadConfig(mainRepoRoot, configPath)) {
    try {
      const hr = getHotReloadStatus({ repoRoot: mainRepoRoot, sandboxRoot, configPath });
      if (hr.activeTarget?.mode === "lane" && hr.activeTarget?.laneId === laneId) {
        hotReloadSwitch = await switchHotReloadTarget({
          repoRoot: mainRepoRoot,
          mode: "main",
          sandboxRoot,
          configPath,
          forceRebuild: false,
          reason: `Removed previewed lane ${laneId}; switched hot-reload back to main`
        });
      }
    } catch {
      // Best-effort hot-reload fallback
    }
  }

  if (lane.worktreePath && existsSync(lane.worktreePath)) {
    const rmArgs = force
      ? ["worktree", "remove", "--force", lane.worktreePath]
      : ["worktree", "remove", lane.worktreePath];
    const rmRes = runGit(rmArgs, mainRepoRoot);
    if (!rmRes.ok) {
      if (!force) {
        throw new Error(`git worktree remove failed: ${rmRes.stderr || rmRes.stdout}`);
      }
      rmSync(lane.worktreePath, { recursive: true, force: true });
      runGit(["worktree", "prune"], mainRepoRoot);
    }
  } else {
    runGit(["worktree", "prune"], mainRepoRoot);
  }

  if (lane.branch) {
    const delFlag = force ? "-D" : "-d";
    runGit(["branch", delFlag, lane.branch], mainRepoRoot);
  }

  withLanesLock(lanesDir, () => {
    deleteLaneManifest(lanesDir, laneId);
  });

  return { ok: true, laneId, removedWorktree: lane.worktreePath, hotReloadSwitch };
}

/**
 * Genuinely runs `npm run verify` inside a lane worktree (or current repo when laneId is omitted)
 * and persists the verified HEAD SHA receipt ONLY when the process exits cleanly with code 0.
 * Solves async/background run_command tasks and manual terminal verification seamlessly.
 */
export function verifyLane({
  repoRoot = process.cwd(),
  laneId = null,
  stdio = "inherit"
} = {}) {
  const gitCtx = requireGitContext(repoRoot);
  let targetWorktree = gitCtx.worktreeRoot;
  let effectiveLaneId = null;

  if (laneId) {
    const lane = readLaneManifest(gitCtx.lanesDir, laneId);
    if (!lane) {
      throw new Error(`Lane "${laneId}" not found.`);
    }
    if (!lane.worktreePath || !existsSync(lane.worktreePath)) {
      throw new Error(`Worktree for lane "${laneId}" not found at ${lane.worktreePath}`);
    }
    targetWorktree = lane.worktreePath;
    effectiveLaneId = lane.laneId;
  }

  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const res = spawnSync(npmBin, ["run", "verify"], {
    cwd: targetWorktree,
    stdio,
    encoding: "utf8",
    shell: process.platform === "win32"
  });

  if (res.error || res.status !== 0) {
    return {
      ok: false,
      laneId: effectiveLaneId,
      worktreePath: targetWorktree,
      exitCode: typeof res.status === "number" ? res.status : 1,
      headSha: getGitContext(targetWorktree)?.headSha || null,
      receipt: null,
      error: res.error?.message || ""
    };
  }

  const wtGit = requireGitContext(targetWorktree);
  const verifiedAt = new Date().toISOString();
  const receipt = syncLaneVerifyReceipt(wtGit, {
    command: "npm run verify",
    verifiedAt,
    conversationId: null
  });

  return {
    ok: true,
    laneId: receipt?.laneId ?? effectiveLaneId,
    worktreePath: wtGit.worktreeRoot,
    branch: wtGit.branch,
    headSha: wtGit.headSha,
    exitCode: 0,
    receipt
  };
}

function parseFlags(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function printHelp() {
  console.log(
    [
      "Evidence-Driven Plugin Dev Kit — Parallel Worktree Lane & Hot-Reload Manager",
      "",
      "Usage:",
      "  node lane-manager.mjs create --lane <id> [--issue <N>] [--base <branch>] [--own <g1,g2>] [--link-node-modules]",
      "  node lane-manager.mjs list [--json]",
      "  node lane-manager.mjs check-overlap --own <g1,g2>",
      "  node lane-manager.mjs verify [--lane <id>] [--json]",
      "  node lane-manager.mjs prepare-pr --lane <id> [--issue <N>] [--audit-file <path>] [--submit]",
      "  node lane-manager.mjs sync-base --lane <id> [--strategy merge|rebase] [--no-fetch]",
      "  node lane-manager.mjs merge --lane <id> --confirm-user-approval [--method squash|merge|rebase] [--github] [--cleanup]",
      "  node lane-manager.mjs remove --lane <id> [--force]",
      "  node lane-manager.mjs hot-reload use --lane <id> | --main [--rebuild]",
      "  node lane-manager.mjs hot-reload status [--json]"
    ].join("\n")
  );
}

async function runCli(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  if (cmd === "hot-reload") {
    const sub = argv[1];
    const { flags } = parseFlags(argv.slice(2));
    const repoRoot = flags.repo || process.cwd();
    const sandboxRoot = flags["sandbox-dir"];
    const configPath = flags.config;

    if (sub === "status") {
      const status = getHotReloadStatus({ repoRoot, sandboxRoot, configPath });
      if (flags.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      const label = status.activeTarget ? formatTargetLabel(status.activeTarget) : "(uninitialized)";
      const sha = status.activeTarget?.headSha ? status.activeTarget.headSha.slice(0, 7) : "unknown";
      console.log(`Active Hot-Reload Target : ${label} @ ${sha}`);
      console.log(`Main HEAD                : ${status.mainBranch} @ ${status.mainHeadSha?.slice(0, 7) || "unknown"}`);
      console.log(`On Latest Main           : ${status.isLatestMain}`);
      console.log(`Target Stale             : ${status.isStale}`);
      console.log(`Pointer File             : ${status.activeTargetFile}`);
      return;
    }

    if (sub === "use") {
      const mode = flags.lane ? "lane" : "main";
      const res = await switchHotReloadTarget({
        repoRoot,
        mode,
        laneId: flags.lane || null,
        sandboxRoot,
        configPath,
        reason: typeof flags.reason === "string" ? flags.reason : "",
        forceRebuild: Boolean(flags.rebuild)
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(res.banner);
      }
      return;
    }

    throw new Error(`Unknown hot-reload subcommand "${sub}". Use "use" or "status".`);
  }

  const { flags } = parseFlags(argv.slice(1));
  const repoRoot = flags.repo || process.cwd();

  if (cmd === "create") {
    const res = createLane({
      repoRoot,
      laneId: flags.lane,
      issueNumber: flags.issue,
      baseBranch: flags.base,
      branch: flags.branch,
      ownedPaths: flags.own,
      allowOverlap: Boolean(flags["allow-overlap"]),
      worktreeRoot: flags["worktree-root"],
      linkNodeModules: Boolean(flags["link-node-modules"])
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[lane-manager] Created lane "${res.manifest.laneId}"`);
      console.log(`  Branch   : ${res.branch} (from ${res.baseBranch})`);
      console.log(`  Worktree : ${res.worktreePath}`);
      console.log(
        `  Owned    : ${res.manifest.ownedPaths.length > 0 ? res.manifest.ownedPaths.join(", ") : "(open: worktree + cross-lane lock)"}`
      );
    }
    return;
  }

  if (cmd === "list") {
    const res = listLanes({
      repoRoot,
      sandboxRoot: flags["sandbox-dir"],
      configPath: flags.config
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (res.lanes.length === 0) {
      console.log("[lane-manager] No active lanes.");
      return;
    }
    for (const l of res.lanes) {
      const previewTag = l.isActiveHotReload ? " [HOT-RELOAD PREVIEW]" : "";
      const verifyTag = l.verifiedForCurrentHead ? "verified" : "unverified";
      console.log(
        `- ${l.laneId}${previewTag} | branch=${l.branch} | status=${l.status} | ${verifyTag} | worktree=${l.worktreePath}`
      );
    }
    return;
  }

  if (cmd === "check-overlap") {
    const res = checkOverlap({
      repoRoot,
      ownedPaths: flags.own,
      excludeLaneId: flags.exclude || null
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(2);
    return;
  }

  if (cmd === "verify") {
    if (flags.lane === true) {
      throw new Error('Missing value for "--lane". Usage: lane-manager.mjs verify --lane <id>');
    }
    const res = verifyLane({
      repoRoot,
      laneId: typeof flags.lane === "string" ? flags.lane : null,
      stdio: flags.json ? ["ignore", "pipe", "pipe"] : "inherit"
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      const targetLabel = res.laneId ? `lane "${res.laneId}"` : `worktree ${res.worktreePath}`;
      console.log(
        `[lane-manager] Verified ${targetLabel} (HEAD=${res.headSha?.slice(0, 7) || "unknown"}) and recorded receipt.`
      );
    } else {
      console.error(
        `[lane-manager] Verification failed (exit=${res.exitCode}) for ${res.worktreePath}; no receipt recorded.`
      );
    }
    if (!res.ok) process.exit(res.exitCode || 1);
    return;
  }

  if (cmd === "prepare-pr") {
    const res = preparePr({
      repoRoot,
      laneId: flags.lane,
      issueNumber: flags.issue,
      auditSummary: typeof flags["audit-summary"] === "string" ? flags["audit-summary"] : "",
      auditFile: typeof flags["audit-file"] === "string" ? flags["audit-file"] : "",
      title: typeof flags.title === "string" ? flags.title : "",
      submit: Boolean(flags.submit)
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.body);
      if (res.prUrl) console.log(`\nPR URL: ${res.prUrl}`);
    }
    return;
  }

  if (cmd === "sync-base") {
    const res = syncBase({
      repoRoot,
      laneId: flags.lane,
      strategy: flags.strategy || "merge",
      fetch: !flags["no-fetch"]
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      console.log(
        `[lane-manager] Synced lane "${res.laneId}" with ${res.targetRef} cleanly (HEAD=${res.headSha?.slice(0, 7) || "unknown"}).`
      );
    } else {
      console.error(
        `[lane-manager] Merge conflicts detected in lane "${res.laneId}" (${res.worktreePath}):\n` +
          res.conflictFiles.map((f) => `  - ${f}`).join("\n") +
          "\nResolve conflicts inside the lane worktree, commit, and re-run `npm run verify`."
      );
    }
    if (!res.ok) process.exit(2);
    return;
  }

  if (cmd === "merge") {
    const res = await mergeLane({
      repoRoot,
      laneId: flags.lane,
      confirmUserApproval: Boolean(flags["confirm-user-approval"]),
      method: flags.method || "squash",
      useGithub: Boolean(flags.github),
      cleanup: Boolean(flags.cleanup),
      sandboxRoot: flags["sandbox-dir"],
      configPath: flags.config,
      commitMessage: typeof flags.message === "string" ? flags.message : ""
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[lane-manager] Merged lane "${res.laneId}" into ${res.baseBranch} (${res.method}, commit=${res.mergedCommitSha?.slice(0, 7) || "unknown"}).`
      );
      if (res.hotReloadSwitch?.banner) {
        console.log("");
        console.log(res.hotReloadSwitch.banner);
      }
      if (res.cleanedUp) {
        console.log(`[lane-manager] Cleaned up worktree and lease for lane "${res.laneId}".`);
      }
    }
    return;
  }

  if (cmd === "remove") {
    const res = await removeLane({
      repoRoot,
      laneId: flags.lane,
      force: Boolean(flags.force),
      sandboxRoot: flags["sandbox-dir"],
      configPath: flags.config
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[lane-manager] Removed lane "${res.laneId}".`);
      if (res.hotReloadSwitch?.banner) {
        console.log("");
        console.log(res.hotReloadSwitch.banner);
      }
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  try {
    await runCli();
  } catch (err) {
    console.error(`[lane-manager] Error: ${err.message}`);
    process.exit(1);
  }
}
