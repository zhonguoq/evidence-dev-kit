#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync, watch } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/**
 * Reusable Zero-Restart Hot-Reloading Stdio MCP Proxy.
 *
 * Self-contained (Node.js built-ins only) because hot-reload-sandbox copies this file
 * standalone into `<consumer-workspace>/dev-plugins/<plugin>/scripts/dev-mcp-proxy.mjs`.
 *
 * Keeps a single persistent stdio JSON-RPC connection open with `agy` CLI while:
 * 1. Transparently hot-swapping the underlying MCP server worker whenever the target bundle changes.
 * 2. Watching an optional `--target-pointer` (.dev-active-target.json) to seamlessly switch
 *    between `main` (default) and any parallel worktree lane without restarting `agy`.
 * 3. Emitting visible MCP `notifications/message` + stderr switch banners whenever the active
 *    target switches or refreshes to a new commit.
 */

function parseCliArgs(argv) {
  let targetScript = process.env.DEV_HOT_RELOAD_TARGET || "";
  let targetPointerFile = process.env.DEV_HOT_RELOAD_TARGET_POINTER || "";
  let statusFile = process.env.DEV_HOT_RELOAD_STATUS_FILE || "";
  let watchDebounceMs = Number(process.env.DEV_HOT_RELOAD_DEBOUNCE_MS || 80);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) {
      targetScript = argv[++i];
    } else if (arg === "--target-pointer" && argv[i + 1]) {
      targetPointerFile = argv[++i];
    } else if (arg === "--status-file" && argv[i + 1]) {
      statusFile = argv[++i];
    } else if (arg === "--debounce-ms" && argv[i + 1]) {
      watchDebounceMs = Number(argv[++i]);
    }
  }

  if (!targetScript && !targetPointerFile) {
    throw new Error(
      "hot-reload-proxy requires --target <path-to-mcp-server.mjs> or --target-pointer <active-target.json>"
    );
  }

  return {
    targetScript: targetScript ? resolve(targetScript) : "",
    targetPointerFile: targetPointerFile ? resolve(targetPointerFile) : "",
    statusFile: statusFile ? resolve(statusFile) : "",
    watchDebounceMs: Number.isFinite(watchDebounceMs) && watchDebounceMs >= 0 ? watchDebounceMs : 80
  };
}

function tryRealpath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function readTargetPointer(pointerFile) {
  if (!pointerFile || !existsSync(pointerFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pointerFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || typeof parsed.targetScript !== "string" || !parsed.targetScript) {
      return null;
    }
    return {
      mode: parsed.mode === "lane" ? "lane" : "main",
      laneId: typeof parsed.laneId === "string" ? parsed.laneId : null,
      issueNumber: typeof parsed.issueNumber === "number" ? parsed.issueNumber : null,
      branch: typeof parsed.branch === "string" ? parsed.branch : null,
      headSha: typeof parsed.headSha === "string" ? parsed.headSha : null,
      targetScript: resolve(parsed.targetScript),
      statusFile: typeof parsed.statusFile === "string" && parsed.statusFile ? resolve(parsed.statusFile) : "",
      switchSeq: typeof parsed.switchSeq === "number" ? parsed.switchSeq : 0,
      reason: typeof parsed.reason === "string" ? parsed.reason : ""
    };
  } catch {
    return null;
  }
}

function readBuildStatus(statusFile) {
  if (!statusFile || !existsSync(statusFile)) {
    return { ok: true, error: "", buildId: 0 };
  }
  try {
    const parsed = JSON.parse(readFileSync(statusFile, "utf8"));
    return {
      ok: parsed.ok !== false,
      error: typeof parsed.error === "string" ? parsed.error : "",
      buildId: typeof parsed.buildId === "number" ? parsed.buildId : 0
    };
  } catch {
    return { ok: true, error: "", buildId: 0 };
  }
}

function formatTargetLabel(meta) {
  if (!meta) return "unknown";
  if (meta.mode === "lane" && meta.laneId) {
    const parts = [meta.branch || `lane/${meta.laneId}`];
    if (meta.issueNumber) parts.push(`Issue #${meta.issueNumber}`);
    return `lane:${meta.laneId} (${parts.join(", ")})`;
  }
  return meta.branch && meta.branch !== "main" ? `main (${meta.branch})` : "main";
}

function writeClientMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

export class HotReloadMcpProxy {
  constructor(options) {
    this.defaultTargetScript = options.targetScript || "";
    this.targetPointerFile = options.targetPointerFile || "";
    this.defaultStatusFile = options.statusFile || "";
    this.watchDebounceMs = options.watchDebounceMs;

    this.worker = null;
    this.workerStamp = "";
    this.workerReady = false;
    this.workerStderr = [];
    this.pendingWorkerResponses = new Map();
    this.internalReqSeq = 1;

    this.activeTargetMeta = null;
    this.watchedTargetKey = "";

    this.clientInitParams = null;
    this.clientInitialized = false;
    this.requestQueue = Promise.resolve();
    this.pointerWatchers = [];
    this.targetWatchers = [];
    this.reloadTimer = null;
    this.closing = false;
  }

  resolveEffectiveTarget() {
    const ptr = readTargetPointer(this.targetPointerFile);
    if (ptr) {
      return {
        ...ptr,
        statusFile: ptr.statusFile || this.defaultStatusFile
      };
    }
    return {
      mode: "main",
      laneId: null,
      issueNumber: null,
      branch: null,
      headSha: null,
      targetScript: this.defaultTargetScript,
      statusFile: this.defaultStatusFile,
      switchSeq: 0,
      reason: ""
    };
  }

  getTargetStamp(effective) {
    if (!effective.targetScript) return "";
    try {
      const st = statSync(effective.targetScript);
      const { buildId } = readBuildStatus(effective.statusFile);
      return [
        effective.targetScript,
        effective.switchSeq,
        effective.headSha || "",
        st.ino,
        st.mtimeMs,
        st.size,
        buildId
      ].join(":");
    } catch {
      return "";
    }
  }

  start() {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
        return;
      }
      this.enqueueClientMessage(msg);
    });

    rl.on("close", () => {
      void this.shutdown();
    });

    this.setupPointerWatchers();
    this.refreshTargetWatchers(this.resolveEffectiveTarget());
  }

  scheduleReloadCheck() {
    if (this.closing) return;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      this.enqueueReloadCheck();
    }, this.watchDebounceMs);
  }

  watchFileList(filePaths, targetBucket) {
    const dirMap = new Map();
    const registerWatchPath = (filePath) => {
      if (!filePath) return;
      const dir = dirname(filePath);
      const name = basename(filePath);
      if (!dirMap.has(dir)) {
        dirMap.set(dir, new Set());
      }
      dirMap.get(dir).add(name);
    };

    for (const p of filePaths) {
      if (!p) continue;
      registerWatchPath(p);
      registerWatchPath(tryRealpath(p));
    }

    for (const [dir, watchedNames] of dirMap.entries()) {
      try {
        const w = watch(dir, (_eventType, filename) => {
          if (!filename || watchedNames.has(String(filename))) {
            this.scheduleReloadCheck();
          }
        });
        w.on("error", () => {});
        targetBucket.push(w);
      } catch {
        // Directory watch optional; per-request stamp check still guarantees freshness
      }
    }
  }

  setupPointerWatchers() {
    if (!this.targetPointerFile) return;
    this.watchFileList([this.targetPointerFile], this.pointerWatchers);
  }

  refreshTargetWatchers(effective) {
    const key = `${effective.targetScript}|${effective.statusFile}`;
    if (key === this.watchedTargetKey) return;
    this.watchedTargetKey = key;

    for (const w of this.targetWatchers) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    this.targetWatchers = [];
    this.watchFileList([effective.targetScript, effective.statusFile], this.targetWatchers);
  }

  emitTargetSwitchNotice(prevMeta, nextMeta) {
    if (!prevMeta || !nextMeta) return;
    const changed =
      prevMeta.mode !== nextMeta.mode ||
      prevMeta.laneId !== nextMeta.laneId ||
      prevMeta.targetScript !== nextMeta.targetScript ||
      prevMeta.switchSeq !== nextMeta.switchSeq ||
      (prevMeta.headSha && nextMeta.headSha && prevMeta.headSha !== nextMeta.headSha);

    if (!changed) return;

    const prevLabel = formatTargetLabel(prevMeta);
    const nextLabel = formatTargetLabel(nextMeta);
    const shortSha = nextMeta.headSha ? ` @ ${nextMeta.headSha.slice(0, 7)}` : "";
    const reasonSuffix = nextMeta.reason ? ` — ${nextMeta.reason}` : "";

    let notice;
    if (nextMeta.mode === "lane") {
      notice = `🔀 [hot-reload] Switched target: ${prevLabel} -> ${nextLabel}${shortSha}${reasonSuffix}`;
    } else if (prevMeta.mode === "lane" && nextMeta.mode === "main") {
      notice = `✅ [hot-reload] Switched back to ${nextLabel}${shortSha}${reasonSuffix}`;
    } else {
      notice = `🔄 [hot-reload] Refreshed ${nextLabel}${shortSha}${reasonSuffix}`;
    }

    process.stderr.write(`${notice}\n`);
    if (this.clientInitialized) {
      writeClientMessage({
        jsonrpc: "2.0",
        method: "notifications/message",
        params: {
          level: "notice",
          logger: "evidence-dev-kit",
          data: notice
        }
      });
    }
  }

  enqueueReloadCheck() {
    this.requestQueue = this.requestQueue
      .then(async () => {
        if (this.closing || !this.clientInitialized || !this.clientInitParams) return;
        const effective = this.resolveEffectiveTarget();
        this.refreshTargetWatchers(effective);

        const buildStatus = readBuildStatus(effective.statusFile);
        if (!buildStatus.ok) return;
        const currentStamp = this.getTargetStamp(effective);
        if (!currentStamp || currentStamp === this.workerStamp) return;

        const prevMeta = this.activeTargetMeta;
        try {
          await this.restartWorker(effective, currentStamp);
          this.emitTargetSwitchNotice(prevMeta, effective);
          writeClientMessage({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
          writeClientMessage({ jsonrpc: "2.0", method: "notifications/resources/list_changed" });
        } catch (err) {
          process.stderr.write(`[dev-mcp-proxy] Background reload failed: ${err.message}\n`);
        }
      })
      .catch(() => {});
  }

  enqueueClientMessage(msg) {
    this.requestQueue = this.requestQueue
      .then(() => this.handleClientMessage(msg))
      .catch((err) => {
        if (msg && msg.id !== undefined && msg.method !== undefined) {
          if (msg.method === "tools/call") {
            writeClientMessage({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `[dev-mcp-proxy] Worker error (fix code and retry; no CLI restart needed): ${err.message}`
                  }
                ]
              }
            });
          } else {
            writeClientMessage({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: `[dev-mcp-proxy] ${err.message}` }
            });
          }
        }
      });
  }

  async handleClientMessage(msg) {
    if (this.closing) return;

    if (msg.method === undefined && msg.id !== undefined) {
      if (this.worker && this.worker.stdin.writable) {
        this.worker.stdin.write(`${JSON.stringify(msg)}\n`);
      }
      return;
    }

    const effective = this.resolveEffectiveTarget();
    this.refreshTargetWatchers(effective);

    if (msg.method === "initialize") {
      this.clientInitParams = msg.params ?? {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "dev-mcp-proxy", version: "2.0.0" }
      };
      await this.ensureFreshWorker(effective, { skipReplayInit: true });
      const initResult = await this.sendToWorkerAndWait(
        {
          jsonrpc: "2.0",
          id: this.nextInternalId(),
          method: "initialize",
          params: this.clientInitParams
        },
        15_000
      );
      this.workerReady = !initResult.error;
      writeClientMessage({
        jsonrpc: "2.0",
        id: msg.id,
        ...(initResult.error ? { error: initResult.error } : { result: initResult.result })
      });
      return;
    }

    if (msg.method === "notifications/initialized") {
      this.clientInitialized = true;
      if (this.worker && this.worker.stdin.writable) {
        this.worker.stdin.write(`${JSON.stringify(msg)}\n`);
      }
      return;
    }

    const buildStatus = readBuildStatus(effective.statusFile);
    if (!buildStatus.ok && msg.id !== undefined && msg.method !== "ping") {
      const errDetail = buildStatus.error || "Unknown esbuild compilation error";
      if (msg.method === "tools/call") {
        writeClientMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text:
                  `[dev-hot-reload] Incremental build failed (${formatTargetLabel(effective)}) — fix the error below and retry (no CLI restart needed):\n\n` +
                  errDetail
              }
            ]
          }
        });
        return;
      }

      writeClientMessage({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32000,
          message: `[dev-hot-reload] Incremental build failed (no CLI restart needed): ${errDetail}`
        }
      });
      return;
    }

    const prevMeta = this.activeTargetMeta;
    const reloaded = await this.ensureFreshWorker(effective, { skipReplayInit: false });
    if (reloaded && this.clientInitialized) {
      this.emitTargetSwitchNotice(prevMeta, effective);
      writeClientMessage({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      writeClientMessage({ jsonrpc: "2.0", method: "notifications/resources/list_changed" });
    }

    if (msg.id === undefined) {
      if (this.worker && this.worker.stdin.writable) {
        this.worker.stdin.write(`${JSON.stringify(msg)}\n`);
      }
      return;
    }

    const internalId = this.nextInternalId();
    const workerResp = await this.sendToWorkerAndWait({
      ...msg,
      id: internalId
    });

    writeClientMessage({
      jsonrpc: "2.0",
      id: msg.id,
      ...(workerResp.error ? { error: workerResp.error } : { result: workerResp.result })
    });
  }

  nextInternalId() {
    const id = `__proxy_${this.internalReqSeq}`;
    this.internalReqSeq += 1;
    return id;
  }

  async ensureFreshWorker(effective, { skipReplayInit }) {
    const currentStamp = this.getTargetStamp(effective);
    if (!currentStamp) {
      throw new Error(
        `Target MCP script not found at ${effective.targetScript || "(unset)"}. Is \`npm run dev\` running?`
      );
    }

    const needsRestart =
      !this.worker || this.worker.exitCode !== null || this.worker.killed || currentStamp !== this.workerStamp;

    if (!needsRestart) {
      return false;
    }

    const hadPreviousWorker = Boolean(this.workerStamp);
    await this.restartWorker(effective, currentStamp, { skipReplayInit });
    return hadPreviousWorker;
  }

  async restartWorker(effective, newStamp, { skipReplayInit = false } = {}) {
    await this.killWorker();

    this.workerStderr = [];
    this.workerReady = false;

    const child = spawn(process.execPath, [effective.targetScript], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env
    });

    this.worker = child;
    this.workerStamp = newStamp;
    this.activeTargetMeta = { ...effective };

    child.stdin.on("error", () => {});

    const rejectActivePending = (errMsg) => {
      if (this.worker !== child) return;
      this.worker = null;
      this.workerReady = false;
      for (const [id, pending] of this.pendingWorkerResponses.entries()) {
        this.pendingWorkerResponses.delete(id);
        pending.reject(new Error(errMsg));
      }
    };

    child.on("error", (err) => {
      rejectActivePending(`MCP worker process error: ${err.message}`);
    });

    const stdoutRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdoutRl.on("line", (line) => {
      if (this.worker !== child) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (msg.id !== undefined && this.pendingWorkerResponses.has(msg.id)) {
        const { resolve: res } = this.pendingWorkerResponses.get(msg.id);
        this.pendingWorkerResponses.delete(msg.id);
        res(msg);
      } else if (msg.id !== undefined && msg.method && child.stdin.writable) {
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Method not supported by dev-mcp-proxy: ${msg.method}` }
          })}\n`
        );
      } else if (msg.id === undefined && msg.method && this.workerReady) {
        writeClientMessage(msg);
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (this.worker === child) {
        this.workerStderr.push(text);
        if (this.workerStderr.length > 20) this.workerStderr.shift();
      }
      process.stderr.write(text);
    });

    child.on("exit", (code, signal) => {
      if (this.worker !== child) return;
      const errDetail = this.workerStderr.join("").trim();
      const errMsg = `MCP worker exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${errDetail ? `: ${errDetail}` : ""}`;
      rejectActivePending(errMsg);
    });

    if (!skipReplayInit && this.clientInitParams) {
      const initResp = await this.sendToWorkerAndWait(
        {
          jsonrpc: "2.0",
          id: this.nextInternalId(),
          method: "initialize",
          params: this.clientInitParams
        },
        15_000
      );
      if (initResp.error) {
        throw new Error(`Worker re-initialize failed: ${initResp.error.message}`);
      }
      if (this.clientInitialized && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      }
      this.workerReady = true;
    }
  }

  sendToWorkerAndWait(payload, timeoutMs = 60_000) {
    return new Promise((resolvePromise, rejectPromise) => {
      const child = this.worker;
      if (!child || !child.stdin.writable) {
        rejectPromise(new Error("MCP worker is not running"));
        return;
      }

      const timer = setTimeout(() => {
        if (this.pendingWorkerResponses.has(payload.id)) {
          this.pendingWorkerResponses.delete(payload.id);
          rejectPromise(new Error(`Timed out waiting for MCP worker response to ${payload.method}`));
        }
      }, timeoutMs);

      this.pendingWorkerResponses.set(payload.id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        }
      });

      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async killWorker() {
    const child = this.worker;
    if (!child) return;
    this.worker = null;
    this.workerReady = false;

    for (const [id, pending] of this.pendingWorkerResponses.entries()) {
      this.pendingWorkerResponses.delete(id);
      pending.reject(new Error("MCP worker restarted for hot reload"));
    }

    if (child.exitCode !== null || child.killed) return;

    await new Promise((done) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore
        }
        done();
      }, 1500);

      child.once("exit", () => {
        clearTimeout(killTimer);
        done();
      });

      try {
        child.stdin.end();
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        done();
      }
    });
  }

  async shutdown() {
    if (this.closing) return;
    this.closing = true;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    for (const w of [...this.pointerWatchers, ...this.targetWatchers]) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    await this.killWorker();
    process.exit(0);
  }
}

export function startProxyFromCli(argv = process.argv.slice(2)) {
  const options = parseCliArgs(argv);
  const proxy = new HotReloadMcpProxy(options);
  process.on("SIGINT", () => void proxy.shutdown());
  process.on("SIGTERM", () => void proxy.shutdown());
  proxy.start();
  return proxy;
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
  startProxyFromCli();
}
