#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadHotReloadConfig } from "./hot-reload-config.mjs";
import { atomicWriteFile, atomicWriteJson, getGitContext } from "./lane-guard.mjs";

const KIT_SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const PROXY_TEMPLATE_PATH = resolve(KIT_SCRIPTS_DIR, "hot-reload-proxy.mjs");

export const ACTIVE_TARGET_FILENAME = ".dev-active-target.json";
export const HOT_RELOAD_STATE_MD = ".dev-hot-reload-state.md";
export const BUILD_STATUS_FILENAME = ".dev-build-status.json";

export function resolveSandboxRoot(config, sandboxRoot) {
  const effective =
    sandboxRoot ||
    process.env[config.sandboxEnvVar] ||
    join(realpathSync(tmpdir()), config.sandboxName);
  mkdirSync(resolve(effective), { recursive: true });
  return realpathSync(resolve(effective));
}

export function renderHotReloadStateMarkdown(target) {
  const shortSha = target.headSha ? target.headSha.slice(0, 7) : "unknown";
  const modeBadge =
    target.mode === "lane"
      ? `LANE PREVIEW (\`${target.laneId}\`)`
      : "MAIN (Default — merged changes only)";

  return [
    "# Active Hot-Reload Target",
    "",
    `- **Mode**: ${modeBadge}`,
    `- **Branch**: \`${target.branch || "unknown"}\``,
    `- **Commit**: \`${shortSha}\``,
    ...(target.issueNumber ? [`- **Issue**: #${target.issueNumber}`] : []),
    `- **Repo / Worktree**: \`${target.repoRoot}\``,
    `- **MCP Target**: \`${target.targetScript}\``,
    `- **Switch Seq**: ${target.switchSeq ?? 1}`,
    `- **Switched At**: ${target.switchedAt || new Date().toISOString()}`,
    ...(target.reason ? [`- **Reason**: ${target.reason}`] : []),
    ""
  ].join("\n");
}

/**
 * Prepares or updates an isolated zero-restart dev consumer workspace outside the repo
 * using real synced files (zero symlinks) registered via `.agents/plugins.json`.
 * Preserves any non-target `mcpServers` entries present in the plugin's `mcp_config.json`.
 *
 * Supports pointer-based hot switching (`activeTarget`) so a single persistent `agy` session
 * defaults to `main`, can switch seamlessly to preview a worktree lane, and switches back to
 * latest `main` after merge without restarting `agy`.
 */
export function prepareHotReloadSandbox({
  repoRoot = process.cwd(),
  sandboxRoot,
  configPath,
  activeTarget = null
} = {}) {
  const primaryConfig = loadHotReloadConfig(repoRoot, configPath);
  const sourceRepoRoot = activeTarget?.repoRoot ? resolve(activeTarget.repoRoot) : primaryConfig.repoRoot;
  const sourceConfig =
    sourceRepoRoot === primaryConfig.repoRoot
      ? primaryConfig
      : loadHotReloadConfig(sourceRepoRoot, configPath);

  const absSandboxRoot = resolveSandboxRoot(primaryConfig, sandboxRoot);
  const consumerWorkspace = join(absSandboxRoot, "consumer-workspace");
  const devPluginsContainer = join(consumerWorkspace, "dev-plugins");
  const pluginDir = join(devPluginsContainer, primaryConfig.pluginName);
  const pluginScriptsDir = join(pluginDir, "scripts");
  const agentsDir = join(consumerWorkspace, ".agents");
  const statusFile = join(absSandboxRoot, BUILD_STATUS_FILENAME);
  const activeTargetFile = join(absSandboxRoot, ACTIVE_TARGET_FILENAME);
  const stateBannerPath = join(consumerWorkspace, HOT_RELOAD_STATE_MD);
  const pluginDataDir = join(absSandboxRoot, "plugin-data");

  mkdirSync(consumerWorkspace, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(pluginDataDir, { recursive: true });

  // Clean up legacy symlink-based .agents/plugins if present from earlier dev runs
  rmSync(join(agentsDir, "plugins"), { recursive: true, force: true });

  // Initialize a genuine git repo so agy stops upward discovery cleanly
  if (!existsSync(join(consumerWorkspace, ".git", "HEAD"))) {
    rmSync(join(consumerWorkspace, ".git"), { recursive: true, force: true });
    execFileSync("git", ["init", "-q"], { cwd: consumerWorkspace });
  }

  // Copy real plugin files (zero symlinks) cleanly from the currently active source repo/worktree
  rmSync(pluginDir, { recursive: true, force: true });
  mkdirSync(devPluginsContainer, { recursive: true });
  cpSync(sourceConfig.pluginDirAbs, pluginDir, { recursive: true, force: true, dereference: true });

  // Copy standalone hot-reload proxy script into plugin scripts/dev-mcp-proxy.mjs
  mkdirSync(pluginScriptsDir, { recursive: true });
  const installedProxyPath = join(pluginScriptsDir, "dev-mcp-proxy.mjs");
  cpSync(PROXY_TEMPLATE_PATH, installedProxyPath, { force: true });
  chmodSync(installedProxyPath, 0o755);

  // Preserve any other mcpServers entries while routing config.mcpServerKey through the proxy
  const mcpConfigPath = join(pluginDir, "mcp_config.json");
  let existingMcpConfig = { mcpServers: {} };
  if (existsSync(mcpConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(mcpConfigPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existingMcpConfig = {
          ...parsed,
          mcpServers:
            parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
              ? { ...parsed.mcpServers }
              : {}
        };
      }
    } catch {
      existingMcpConfig = { mcpServers: {} };
    }
  }

  const priorServerEnv =
    existingMcpConfig.mcpServers[primaryConfig.mcpServerKey]?.env &&
    typeof existingMcpConfig.mcpServers[primaryConfig.mcpServerKey].env === "object" &&
    !Array.isArray(existingMcpConfig.mcpServers[primaryConfig.mcpServerKey].env)
      ? existingMcpConfig.mcpServers[primaryConfig.mcpServerKey].env
      : {};

  existingMcpConfig.mcpServers[primaryConfig.mcpServerKey] = {
    command: "node",
    args: [
      "${PLUGIN_ROOT}/scripts/dev-mcp-proxy.mjs",
      "--target-pointer",
      activeTargetFile,
      "--target",
      sourceConfig.mcpTargetAbs,
      "--status-file",
      statusFile
    ],
    env: {
      ...priorServerEnv,
      ...sourceConfig.mcpEnv,
      [primaryConfig.dataDirEnvVar]: pluginDataDir
    }
  };

  writeFileSync(mcpConfigPath, `${JSON.stringify(existingMcpConfig, null, 2)}\n`, "utf8");

  const pluginsJson = {
    entries: [
      {
        path: "dev-plugins",
        include_only: [primaryConfig.pluginName]
      }
    ]
  };
  writeFileSync(join(agentsDir, "plugins.json"), `${JSON.stringify(pluginsJson, null, 2)}\n`, "utf8");

  let effectiveTarget = activeTarget;
  if (!effectiveTarget && !existsSync(activeTargetFile)) {
    const gitCtx = getGitContext(sourceConfig.repoRoot);
    effectiveTarget = {
      version: 1,
      mode: "main",
      laneId: null,
      issueNumber: null,
      branch: gitCtx?.branch || "main",
      headSha: gitCtx?.headSha || null,
      repoRoot: sourceConfig.repoRoot,
      pluginDir: sourceConfig.pluginDirAbs,
      targetScript: sourceConfig.mcpTargetAbs,
      statusFile,
      switchSeq: 1,
      previousTarget: null,
      switchedAt: new Date().toISOString(),
      reason: "Initialized default hot-reload target on main"
    };
  }

  if (effectiveTarget) {
    const normalizedTarget = {
      ...effectiveTarget,
      version: 1,
      repoRoot: sourceConfig.repoRoot,
      pluginDir: sourceConfig.pluginDirAbs,
      targetScript: sourceConfig.mcpTargetAbs,
      statusFile
    };
    atomicWriteJson(activeTargetFile, normalizedTarget);
    atomicWriteFile(stateBannerPath, renderHotReloadStateMarkdown(normalizedTarget));
    effectiveTarget = normalizedTarget;
  }

  if (!existsSync(statusFile)) {
    atomicWriteJson(statusFile, {
      ok: true,
      buildId: 0,
      builtAt: new Date().toISOString(),
      mode: effectiveTarget?.mode || "main",
      laneId: effectiveTarget?.laneId || null,
      branch: effectiveTarget?.branch || null,
      headSha: effectiveTarget?.headSha || null
    });
  }

  const workspaceReadme = join(consumerWorkspace, "README.md");
  if (!existsSync(workspaceReadme)) {
    writeFileSync(
      workspaceReadme,
      [
        `# ${primaryConfig.pluginName} Dev Consumer Sandbox`,
        "",
        `This isolated temporary workspace loads \`${primaryConfig.pluginName}\` in **Zero-Restart Hot-Reload Mode**`,
        "via `.agents/plugins.json` using real synced files (zero symlinks).",
        "",
        "- **Default target**: Only changes merged to `main` take effect automatically.",
        "- **Preview a parallel lane**: Run `lane-manager.mjs hot-reload use --lane <id>` to switch seamlessly without restarting `agy`.",
        "- **After merge**: Confirming merge automatically switches hot-reload back to latest `main` and notifies the active session.",
        ""
      ].join("\n"),
      "utf8"
    );
  }

  return {
    pluginName: primaryConfig.pluginName,
    sandboxRoot: absSandboxRoot,
    consumerWorkspace,
    pluginDir,
    statusFile,
    activeTargetFile,
    stateBannerPath,
    pluginDataDir,
    activeTarget: effectiveTarget
  };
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
  const info = prepareHotReloadSandbox({
    repoRoot: readFlag("--repo") || process.cwd(),
    configPath: readFlag("--config"),
    sandboxRoot: readFlag("--sandbox-dir")
  });
  console.log(JSON.stringify(info, null, 2));
}
