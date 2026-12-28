#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, realpathSync, watch } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadHotReloadConfig } from "./hot-reload-config.mjs";
import { prepareHotReloadSandbox } from "./hot-reload-sandbox.mjs";
import {
  formatSwitchBanner,
  formatTargetLabel,
  readActiveTargetPointer,
  readBuildStatusFile,
  switchHotReloadTarget
} from "./hot-reload-target.mjs";
import { atomicWriteJson, getGitContext } from "./lane-guard.mjs";

function loadEsbuild(primaryRepoRoot, fallbackRepoRoot) {
  for (const dir of [primaryRepoRoot, fallbackRepoRoot]) {
    if (!dir) continue;
    const pkgPath = resolve(dir, "package.json");
    if (!existsSync(pkgPath)) continue;
    try {
      const req = createRequire(pkgPath);
      return req("esbuild");
    } catch {
      // Try fallback
    }
  }
  throw new Error(`Could not resolve "esbuild" from ${primaryRepoRoot} or ${fallbackRepoRoot}`);
}

/**
 * Starts incremental esbuild watch + real-file dev sandbox sync driven by dev-hot-reload.json.
 *
 * By default watches `main` only so parallel worktree lanes never disrupt active development.
 * Watches `.dev-active-target.json`: when `lane-manager.mjs hot-reload use --lane <id>` or
 * `merge` switches the active target, seamlessly rebinds esbuild + asset watchers and prints
 * a high-visibility banner without requiring any restart.
 */
export async function startHotReloadWatch({
  repoRoot = process.cwd(),
  sandboxRoot,
  configPath,
  laneId = null
} = {}) {
  const callerGit = getGitContext(repoRoot);
  const mainRepoRoot = callerGit ? callerGit.mainRepoRoot : resolve(repoRoot);

  const initialSwitch = await switchHotReloadTarget({
    repoRoot: mainRepoRoot,
    mode: laneId ? "lane" : "main",
    laneId,
    sandboxRoot,
    configPath,
    reason: laneId
      ? `Started hot-reload watch previewing lane ${laneId}`
      : "Started default hot-reload watch on main",
    forceRebuild: false
  });

  const sandbox = initialSwitch.sandbox;
  let activeTarget = initialSwitch.activeTarget;
  let buildId = readBuildStatusFile(sandbox.statusFile)?.buildId ?? 0;

  let contexts = [];
  let assetWatchers = [];
  let assetSyncTimer = null;
  let pointerTimer = null;
  let rebinding = Promise.resolve();
  let closing = false;

  async function disposeActiveWatchers() {
    if (assetSyncTimer) {
      clearTimeout(assetSyncTimer);
      assetSyncTimer = null;
    }
    for (const w of assetWatchers) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    assetWatchers = [];
    const oldContexts = contexts;
    contexts = [];
    await Promise.all(
      oldContexts.map(async (ctx) => {
        try {
          await ctx.dispose();
        } catch {
          // Ignore
        }
      })
    );
  }

  async function bindToTarget(targetMeta) {
    await disposeActiveWatchers();
    if (closing) return;

    const targetConfig = loadHotReloadConfig(targetMeta.repoRoot, configPath);
    const targetStates = {};
    for (const t of targetConfig.esbuildTargets) {
      targetStates[t.label] = { ok: true, error: "" };
      mkdirSync(dirname(t.outfileAbs), { recursive: true });
    }

    function writeBuildStatusAtomic(lastTarget) {
      const errors = Object.entries(targetStates)
        .filter(([, state]) => !state.ok && state.error)
        .map(([name, state]) => `[${name}]\n${state.error}`);

      const currentGit = getGitContext(targetConfig.repoRoot);
      atomicWriteJson(sandbox.statusFile, {
        ok: Object.values(targetStates).every((state) => state.ok),
        buildId,
        builtAt: new Date().toISOString(),
        mode: targetMeta.mode,
        laneId: targetMeta.laneId ?? null,
        branch: currentGit?.branch || targetMeta.branch || null,
        headSha: currentGit?.headSha || targetMeta.headSha || null,
        target: lastTarget,
        error: errors.join("\n\n"),
        targets: targetStates
      });
    }

    const ignoredOutfiles = new Set(targetConfig.esbuildTargets.map((t) => resolve(t.outfileAbs)));

    if (targetConfig.esbuildTargets.length > 0) {
      const { context } = loadEsbuild(targetConfig.repoRoot, mainRepoRoot);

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

      const labelPrefix = `${targetConfig.pluginName}-dev:${formatTargetLabel(targetMeta)}`;
      for (const target of targetConfig.esbuildTargets) {
        let startMs = Date.now();
        const ctx = await context({
          ...commonOptions,
          entryPoints: [target.entryAbs],
          outfile: target.outfileAbs,
          plugins: [
            {
              name: `dev-hot-reload-reporter-${target.label}`,
              setup(build) {
                build.onStart(() => {
                  startMs = Date.now();
                });
                build.onEnd((result) => {
                  const elapsed = Date.now() - startMs;
                  if (result.errors.length > 0) {
                    const formatted = result.errors
                      .map((e) => {
                        const loc = e.location
                          ? `${e.location.file}:${e.location.line}:${e.location.column}`
                          : "";
                        return `${loc ? `${loc}: ` : ""}${e.text}`;
                      })
                      .join("\n");
                    targetStates[target.label] = { ok: false, error: formatted };
                    writeBuildStatusAtomic(target.label);
                    console.error(`\n❌ [${labelPrefix}] ${target.label} build failed (${elapsed}ms):\n${formatted}\n`);
                    return;
                  }

                  try {
                    chmodSync(target.outfileAbs, 0o755);
                  } catch {
                    // Ignore chmod failures on non-POSIX filesystems
                  }

                  buildId += 1;
                  targetStates[target.label] = { ok: true, error: "" };
                  writeBuildStatusAtomic(target.label);
                  console.log(
                    `⚡ [${labelPrefix}] Rebuilt ${target.label} (#${buildId}) in ${elapsed}ms — running agy CLI hot-reloads automatically`
                  );
                });
              }
            }
          ]
        });
        contexts.push(ctx);
      }

      await Promise.all(contexts.map((ctx) => ctx.watch()));
    }

    function scheduleAssetSync(changedLabel) {
      if (assetSyncTimer) clearTimeout(assetSyncTimer);
      assetSyncTimer = setTimeout(() => {
        assetSyncTimer = null;
        try {
          prepareHotReloadSandbox({
            repoRoot: mainRepoRoot,
            sandboxRoot: sandbox.sandboxRoot,
            configPath,
            activeTarget: targetMeta
          });
          console.log(
            `🔄 [${targetConfig.pluginName}-dev:${formatTargetLabel(targetMeta)}] Synced ${changedLabel} -> dev sandbox`
          );
        } catch (err) {
          console.error(`[${targetConfig.pluginName}-dev] Failed to sync ${changedLabel}: ${err.message}`);
        }
      }, 60);
    }

    for (const rel of targetConfig.watchAssetDirs) {
      try {
        const dir = resolve(targetConfig.pluginDirAbs, rel);
        const w = watch(dir, (_event, filename) => {
          if (!filename) return;
          const name = String(filename);
          const changedAbs = resolve(dir, name);
          if (ignoredOutfiles.has(changedAbs)) return;
          scheduleAssetSync(rel === "." ? name : `${rel}/${name}`);
        });
        w.on("error", () => {});
        assetWatchers.push(w);
      } catch {
        // Optional watch directory
      }
    }
  }

  await bindToTarget(activeTarget);

  const pointerDir = dirname(sandbox.activeTargetFile);
  const pointerName = basename(sandbox.activeTargetFile);
  const pointerWatcher = watch(pointerDir, (_event, filename) => {
    if (closing) return;
    if (filename && String(filename) !== pointerName) return;
    if (pointerTimer) clearTimeout(pointerTimer);
    pointerTimer = setTimeout(() => {
      pointerTimer = null;
      rebinding = rebinding
        .then(async () => {
          const next = readActiveTargetPointer(sandbox.activeTargetFile);
          if (!next) return;
          const changed =
            next.switchSeq !== activeTarget.switchSeq ||
            next.repoRoot !== activeTarget.repoRoot ||
            next.mode !== activeTarget.mode ||
            next.laneId !== activeTarget.laneId;
          if (!changed) return;

          const prev = activeTarget;
          activeTarget = next;
          console.log(`\n${formatSwitchBanner(prev, next, { rebuilt: false, synced: true })}\n`);
          await bindToTarget(next);
        })
        .catch((err) => {
          console.error(`[hot-reload-watch] Failed to switch active target: ${err.message}`);
        });
    }, 60);
  });
  pointerWatcher.on("error", () => {});

  console.log("");
  console.log(initialSwitch.banner);
  console.log(` Dev Sandbox Workspace : ${sandbox.consumerWorkspace}`);
  console.log(` Active Target Pointer : ${sandbox.activeTargetFile}`);
  console.log(` Build Status File     : ${sandbox.statusFile}`);
  console.log("");
  console.log(" 👉 Open a NEW terminal and launch agy (stays running, zero restarts):");
  console.log("    npm run dev:agy");
  console.log(" 👉 Preview a parallel lane without restarting agy:");
  console.log("    node kits/evidence-dev-kit/scripts/lane-manager.mjs hot-reload use --lane <lane-id>");
  console.log(" 👉 Return to main:");
  console.log("    node kits/evidence-dev-kit/scripts/lane-manager.mjs hot-reload use --main");
  console.log("========================================================================");
  console.log("Watching for changes... Press Ctrl+C to stop.\n");

  const shutdown = async () => {
    if (closing) return;
    closing = true;
    if (pointerTimer) clearTimeout(pointerTimer);
    try {
      pointerWatcher.close();
    } catch {
      // Ignore
    }
    await disposeActiveWatchers();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  return { sandbox, activeTarget, shutdown };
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
  const readFlag = (flag) => {
    const idx = argv.indexOf(flag);
    return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : undefined;
  };
  await startHotReloadWatch({
    repoRoot: readFlag("--repo") || process.cwd(),
    configPath: readFlag("--config"),
    sandboxRoot: readFlag("--sandbox-dir"),
    laneId: readFlag("--lane") || null
  });
}
