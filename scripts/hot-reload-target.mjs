#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { loadHotReloadConfig } from "./hot-reload-config.mjs";
import {
  ACTIVE_TARGET_FILENAME,
  BUILD_STATUS_FILENAME,
  prepareHotReloadSandbox,
  resolveSandboxRoot
} from "./hot-reload-sandbox.mjs";
import {
  atomicWriteJson,
  getGitContext,
  readLaneManifest
} from "./lane-guard.mjs";

export function formatTargetLabel(target) {
  if (!target) return "unknown";
  if (target.mode === "lane" && target.laneId) {
    const parts = [target.branch || `lane/${target.laneId}`];
    if (target.issueNumber) parts.push(`Issue #${target.issueNumber}`);
    return `lane:${target.laneId} (${parts.join(", ")})`;
  }
  const branch = target.branch || "main";
  return branch === "main" ? "main" : `main (${branch})`;
}

export function formatSwitchBanner(previousTarget, activeTarget, { rebuilt = false, synced = true } = {}) {
  const prevLabel = previousTarget ? formatTargetLabel(previousTarget) : "(none)";
  const nextLabel = formatTargetLabel(activeTarget);
  const shortSha = activeTarget.headSha ? activeTarget.headSha.slice(0, 7) : "unknown";
  const isReturningToMain = previousTarget?.mode === "lane" && activeTarget.mode === "main";
  const icon = activeTarget.mode === "lane" ? "🔀" : isReturningToMain ? "✅" : "🔄";
  const heading =
    activeTarget.mode === "lane"
      ? "HOT-RELOAD SWITCHED TO LANE PREVIEW"
      : isReturningToMain
        ? "HOT-RELOAD SWITCHED BACK TO LATEST MAIN"
        : "HOT-RELOAD ACTIVE ON MAIN";

  return [
    "========================================================================",
    ` ${icon} ${heading}`,
    "========================================================================",
    ` Transition : ${prevLabel} -> ${nextLabel}`,
    ` Commit SHA : ${shortSha}${activeTarget.headSha ? ` (${activeTarget.headSha})` : ""}`,
    ` Worktree   : ${activeTarget.repoRoot}`,
    ` Sync/Build : sandboxSynced=${synced}, rebuilt=${rebuilt}, switchSeq=#${activeTarget.switchSeq}`,
    ...(activeTarget.reason ? [` Reason     : ${activeTarget.reason}`] : []),
    "========================================================================"
  ].join("\n");
}

export function readActiveTargetPointer(pointerFile) {
  if (!pointerFile || !existsSync(pointerFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pointerFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function readBuildStatusFile(statusFile) {
  if (!statusFile || !existsSync(statusFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(statusFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function loadEsbuildFromRepos(primaryDir, fallbackDir) {
  const dirs = [primaryDir, fallbackDir].filter(Boolean);
  let lastErr = null;
  for (const dir of dirs) {
    const pkgPath = resolve(dir, "package.json");
    if (!existsSync(pkgPath)) continue;
    try {
      const req = createRequire(pkgPath);
      return req("esbuild");
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  throw new Error(`Could not resolve esbuild from ${dirs.join(" or ")}`);
}

export async function buildTargetBundle({
  targetConfig,
  mainRepoRoot,
  force = false
}) {
  const needsBuild = force || !existsSync(targetConfig.mcpTargetAbs);
  if (!needsBuild) {
    return false;
  }

  if (targetConfig.buildCommand && existsSync(targetConfig.buildCommand)) {
    execFileSync(process.execPath, [targetConfig.buildCommand], {
      cwd: targetConfig.repoRoot,
      stdio: "inherit"
    });
    return true;
  }

  if (Array.isArray(targetConfig.esbuildTargets) && targetConfig.esbuildTargets.length > 0) {
    let esbuild;
    try {
      esbuild = loadEsbuildFromRepos(targetConfig.repoRoot, mainRepoRoot);
    } catch {
      // Target repo may not have esbuild installed in minimal tests/repos
      return false;
    }

    const commonOptions = {
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node20",
      sourcemap: false,
      minify: false,
      banner: {
        js: [
          "import { createRequire as __devCreateRequire } from 'node:module';",
          "const require = __devCreateRequire(import.meta.url);"
        ].join("\n")
      }
    };

    for (const target of targetConfig.esbuildTargets) {
      mkdirSync(dirname(target.outfileAbs), { recursive: true });
      await esbuild.build({
        ...commonOptions,
        entryPoints: [target.entryAbs],
        outfile: target.outfileAbs
      });
      try {
        chmodSync(target.outfileAbs, 0o755);
      } catch {
        // Ignore on non-POSIX filesystems
      }
    }
    return true;
  }

  return false;
}

/**
 * Switches the single active hot-reload sandbox between `main` (default) and a specific worktree lane,
 * rebuilds when requested or missing, syncs real plugin assets, bumps `.dev-build-status.json`,
 * and atomically updates `.dev-active-target.json` so running `hot-reload-watch` and `hot-reload-proxy`
 * hot-swap without restarting `agy`.
 */
export async function switchHotReloadTarget({
  repoRoot = process.cwd(),
  mode = "main",
  laneId = null,
  sandboxRoot,
  configPath,
  reason = "",
  forceRebuild = false
} = {}) {
  const callerGit = getGitContext(repoRoot);
  const mainRepoRoot = callerGit ? callerGit.mainRepoRoot : resolve(repoRoot);
  const mainConfig = loadHotReloadConfig(mainRepoRoot, configPath);
  const absSandboxRoot = resolveSandboxRoot(mainConfig, sandboxRoot);
  const activeTargetFile = join(absSandboxRoot, ACTIVE_TARGET_FILENAME);
  const statusFile = join(absSandboxRoot, BUILD_STATUS_FILENAME);

  const previousTarget = readActiveTargetPointer(activeTargetFile);
  const previousStatus = readBuildStatusFile(statusFile);

  let targetRepoRoot = mainRepoRoot;
  let targetLane = null;

  if (mode === "lane") {
    if (!laneId) {
      throw new Error("switchHotReloadTarget(mode='lane') requires laneId");
    }
    if (!callerGit) {
      throw new Error(`Not inside a git repository: ${repoRoot}`);
    }
    targetLane = readLaneManifest(callerGit.lanesDir, laneId);
    if (!targetLane) {
      throw new Error(`Lane "${laneId}" not found in ${callerGit.lanesDir}`);
    }
    if (!targetLane.worktreePath || !existsSync(targetLane.worktreePath)) {
      throw new Error(`Worktree for lane "${laneId}" does not exist at ${targetLane.worktreePath}`);
    }
    targetRepoRoot = targetLane.worktreePath;
  }

  const targetConfig = loadHotReloadConfig(targetRepoRoot, configPath);
  const targetGit = getGitContext(targetConfig.repoRoot);

  const rebuilt = await buildTargetBundle({
    targetConfig,
    mainRepoRoot,
    force: forceRebuild
  });

  const nextSwitchSeq = (typeof previousTarget?.switchSeq === "number" ? previousTarget.switchSeq : 0) + 1;
  const effectiveReason =
    reason ||
    (mode === "lane"
      ? `Switched to preview lane ${laneId} (${targetLane?.branch || targetGit?.branch || "lane"})`
      : "Switched hot-reload back to main");

  const nextTarget = {
    version: 1,
    mode: mode === "lane" ? "lane" : "main",
    laneId: mode === "lane" ? laneId : null,
    issueNumber: mode === "lane" ? (targetLane?.issueNumber ?? null) : null,
    branch: targetGit?.branch || (mode === "lane" ? targetLane?.branch : "main") || "main",
    headSha: targetGit?.headSha || null,
    repoRoot: targetConfig.repoRoot,
    pluginDir: targetConfig.pluginDirAbs,
    targetScript: targetConfig.mcpTargetAbs,
    statusFile,
    switchSeq: nextSwitchSeq,
    previousTarget: previousTarget
      ? {
          mode: previousTarget.mode,
          laneId: previousTarget.laneId ?? null,
          branch: previousTarget.branch ?? null,
          headSha: previousTarget.headSha ?? null
        }
      : null,
    switchedAt: new Date().toISOString(),
    reason: effectiveReason
  };

  const sandbox = prepareHotReloadSandbox({
    repoRoot: mainRepoRoot,
    sandboxRoot: absSandboxRoot,
    configPath,
    activeTarget: nextTarget
  });

  const nextBuildId = (typeof previousStatus?.buildId === "number" ? previousStatus.buildId : 0) + 1;
  atomicWriteJson(statusFile, {
    ok: true,
    buildId: nextBuildId,
    builtAt: new Date().toISOString(),
    mode: nextTarget.mode,
    laneId: nextTarget.laneId,
    branch: nextTarget.branch,
    headSha: nextTarget.headSha,
    target: nextTarget.mode === "lane" ? `lane:${nextTarget.laneId}` : "main",
    error: ""
  });

  const banner = formatSwitchBanner(previousTarget, nextTarget, { rebuilt, synced: true });

  return {
    previousTarget,
    activeTarget: nextTarget,
    sandbox,
    rebuilt,
    banner
  };
}

export function getHotReloadStatus({ repoRoot = process.cwd(), sandboxRoot, configPath } = {}) {
  const callerGit = getGitContext(repoRoot);
  const mainRepoRoot = callerGit ? callerGit.mainRepoRoot : resolve(repoRoot);
  const mainConfig = loadHotReloadConfig(mainRepoRoot, configPath);
  const mainGit = getGitContext(mainRepoRoot);
  const absSandboxRoot = resolveSandboxRoot(mainConfig, sandboxRoot);
  const activeTargetFile = join(absSandboxRoot, ACTIVE_TARGET_FILENAME);
  const statusFile = join(absSandboxRoot, BUILD_STATUS_FILENAME);

  const activeTarget = readActiveTargetPointer(activeTargetFile);
  const buildStatus = readBuildStatusFile(statusFile);
  const currentTargetGit = activeTarget?.repoRoot && existsSync(activeTarget.repoRoot)
    ? getGitContext(activeTarget.repoRoot)
    : null;

  const isMain = !activeTarget || activeTarget.mode === "main";
  const isLatestMain = Boolean(
    isMain &&
    activeTarget?.headSha &&
    mainGit?.headSha &&
    activeTarget.headSha === mainGit.headSha
  );
  const isStale = Boolean(
    activeTarget?.headSha &&
    currentTargetGit?.headSha &&
    activeTarget.headSha !== currentTargetGit.headSha
  );

  return {
    pluginName: mainConfig.pluginName,
    sandboxRoot: absSandboxRoot,
    activeTargetFile,
    statusFile,
    initialized: Boolean(activeTarget),
    activeTarget,
    buildStatus,
    mainBranch: mainGit?.branch || "main",
    mainHeadSha: mainGit?.headSha || null,
    currentTargetHeadSha: currentTargetGit?.headSha || null,
    isMain,
    isLatestMain,
    isStale
  };
}
