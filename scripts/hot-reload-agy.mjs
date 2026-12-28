#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadHotReloadConfig } from "./hot-reload-config.mjs";
import {
  formatTargetLabel,
  getHotReloadStatus,
  switchHotReloadTarget
} from "./hot-reload-target.mjs";
import { getGitContext } from "./lane-guard.mjs";

export async function launchHotReloadAgy({
  repoRoot = process.cwd(),
  sandboxRoot,
  configPath,
  laneId = null,
  agyArgs = []
} = {}) {
  const callerGit = getGitContext(repoRoot);
  const mainRepoRoot = callerGit ? callerGit.mainRepoRoot : resolve(repoRoot);
  const config = loadHotReloadConfig(mainRepoRoot, configPath);

  let sandbox;
  let activeTarget;
  const currentStatus = getHotReloadStatus({ repoRoot: mainRepoRoot, sandboxRoot, configPath });

  if (laneId) {
    const switched = await switchHotReloadTarget({
      repoRoot: mainRepoRoot,
      mode: "lane",
      laneId,
      sandboxRoot,
      configPath,
      reason: `Launched agy explicitly previewing lane ${laneId}`,
      forceRebuild: false
    });
    sandbox = switched.sandbox;
    activeTarget = switched.activeTarget;
    console.log(switched.banner);
  } else if (!currentStatus.initialized) {
    const initialized = await switchHotReloadTarget({
      repoRoot: mainRepoRoot,
      mode: "main",
      sandboxRoot,
      configPath,
      reason: "Initialized default hot-reload on main for agy session",
      forceRebuild: false
    });
    sandbox = initialized.sandbox;
    activeTarget = initialized.activeTarget;
    console.log(initialized.banner);
  } else {
    const refreshed = await switchHotReloadTarget({
      repoRoot: mainRepoRoot,
      mode: currentStatus.activeTarget.mode,
      laneId: currentStatus.activeTarget.laneId,
      sandboxRoot,
      configPath,
      reason: `Attached agy session to active target (${formatTargetLabel(currentStatus.activeTarget)})`,
      forceRebuild: false
    });
    sandbox = refreshed.sandbox;
    activeTarget = refreshed.activeTarget;
    console.log(refreshed.banner);
  }

  console.log(`[dev:agy] Launching agy in isolated hot-reload workspace: ${sandbox.consumerWorkspace}`);
  console.log(`[dev:agy] Active target : ${formatTargetLabel(activeTarget)}`);
  console.log(`[dev:agy] Tip: Keep \`npm run dev\` running in another terminal for zero-restart edits.\n`);

  const child = spawn("agy", agyArgs, {
    cwd: sandbox.consumerWorkspace,
    stdio: "inherit",
    env: process.env
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });

  return { config, sandbox, activeTarget, child };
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
  const argv = process.argv.slice(2);
  let repoRoot = process.cwd();
  let configPath;
  let sandboxRoot;
  let laneId = null;
  const agyArgs = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--repo" && argv[i + 1]) {
      repoRoot = argv[++i];
    } else if (argv[i] === "--config" && argv[i + 1]) {
      configPath = argv[++i];
    } else if (argv[i] === "--sandbox-dir" && argv[i + 1]) {
      sandboxRoot = argv[++i];
    } else if (argv[i] === "--lane" && argv[i + 1]) {
      laneId = argv[++i];
    } else {
      agyArgs.push(argv[i]);
    }
  }
  await launchHotReloadAgy({ repoRoot, sandboxRoot, configPath, laneId, agyArgs });
}
