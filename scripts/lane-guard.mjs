#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export const LANES_SUBDIR = "evidence-dev-lanes";

export function isSafeLaneId(laneId) {
  return (
    typeof laneId === "string" &&
    laneId.length > 0 &&
    laneId.length <= 80 &&
    /^[a-zA-Z0-9._-]+$/.test(laneId) &&
    laneId !== "." &&
    laneId !== ".." &&
    !laneId.startsWith(".")
  );
}

export function resolveNearestRealpath(targetPath) {
  let cursor = resolve(targetPath);
  const tail = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
  let realBase = cursor;
  if (existsSync(cursor)) {
    try {
      realBase = realpathSync(cursor);
    } catch {
      realBase = cursor;
    }
  }
  return tail.length > 0 ? resolve(realBase, ...tail) : realBase;
}

export function isPathInside(parentAbs, childAbs) {
  const realParent = resolveNearestRealpath(parentAbs);
  const realChild = resolveNearestRealpath(childAbs);
  const rel = relative(realParent, realChild);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function normalizeRelPath(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

export function runGit(args, cwd) {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    });
    return { ok: true, stdout: stdout.trim(), stderr: "" };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout ?? "").trim(),
      stderr: String(err?.stderr ?? err?.message ?? "").trim()
    };
  }
}

function findNearestExistingDir(targetPath) {
  let cursor = resolve(targetPath);
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
  try {
    const st = statSync(cursor);
    return st.isDirectory() ? cursor : dirname(cursor);
  } catch {
    return dirname(cursor);
  }
}

export function getGitContext(startPath) {
  if (!startPath || typeof startPath !== "string") return null;
  const searchDir = findNearestExistingDir(startPath);
  if (!searchDir) return null;

  const topRes = runGit(["rev-parse", "--show-toplevel"], searchDir);
  if (!topRes.ok || !topRes.stdout) return null;

  const commonRes = runGit(["rev-parse", "--git-common-dir"], searchDir);
  const gitDirRes = runGit(["rev-parse", "--git-dir"], searchDir);
  if (!commonRes.ok || !gitDirRes.ok) return null;

  const worktreeRoot = resolveNearestRealpath(topRes.stdout);
  const gitCommonDir = resolveNearestRealpath(resolve(searchDir, commonRes.stdout));
  const gitDir = resolveNearestRealpath(resolve(searchDir, gitDirRes.stdout));
  const mainRepoRoot =
    basename(gitCommonDir) === ".git" ? resolveNearestRealpath(dirname(gitCommonDir)) : worktreeRoot;

  const branchRes = runGit(["rev-parse", "--abbrev-ref", "HEAD"], worktreeRoot);
  const headRes = runGit(["rev-parse", "HEAD"], worktreeRoot);

  return {
    worktreeRoot,
    mainRepoRoot,
    gitCommonDir,
    gitDir,
    isSecondaryWorktree: gitDir !== gitCommonDir,
    branch: branchRes.ok && branchRes.stdout && branchRes.stdout !== "HEAD" ? branchRes.stdout : null,
    headSha: headRes.ok && headRes.stdout ? headRes.stdout : null,
    lanesDir: join(gitCommonDir, LANES_SUBDIR)
  };
}

export function atomicWriteFile(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, filePath);
}

export function atomicWriteJson(filePath, data) {
  atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

export function withLanesLock(lanesDir, fn, { timeoutMs = 4000, staleMs = 30_000 } = {}) {
  mkdirSync(lanesDir, { recursive: true });
  const lockPath = join(lanesDir, ".lock");
  const deadline = Date.now() + timeoutMs;
  let fd = null;

  while (fd === null) {
    try {
      fd = openSync(lockPath, "wx");
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock was released concurrently
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lanes lock at ${lockPath}`);
      }
      sleepSync(20);
    }
  }

  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // Ignore
    }
  }
}

export function getLaneManifestPath(lanesDir, laneId) {
  return join(lanesDir, `${laneId}.json`);
}

export function getVerifyReceiptPath(lanesDir, laneKey) {
  return join(lanesDir, `${laneKey}.verify.json`);
}

export function readLaneManifest(lanesDir, laneId) {
  if (!isSafeLaneId(laneId)) return null;
  const p = getLaneManifestPath(lanesDir, laneId);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function writeLaneManifest(lanesDir, manifest) {
  if (!isSafeLaneId(manifest?.laneId)) {
    throw new Error(`Invalid laneId: ${manifest?.laneId}`);
  }
  atomicWriteJson(getLaneManifestPath(lanesDir, manifest.laneId), manifest);
}

export function deleteLaneManifest(lanesDir, laneId) {
  if (!isSafeLaneId(laneId)) return;
  rmSync(getLaneManifestPath(lanesDir, laneId), { force: true });
  rmSync(getVerifyReceiptPath(lanesDir, laneId), { force: true });
}

export function listLaneManifests(lanesDir) {
  if (!lanesDir || !existsSync(lanesDir)) return [];
  const entries = readdirSync(lanesDir);
  const manifests = [];
  for (const name of entries) {
    if (name.startsWith(".") || !name.endsWith(".json") || name.endsWith(".verify.json")) {
      continue;
    }
    try {
      const parsed = JSON.parse(readFileSync(join(lanesDir, name), "utf8"));
      if (parsed && typeof parsed === "object" && typeof parsed.laneId === "string") {
        manifests.push(parsed);
      }
    } catch {
      // Ignore malformed manifest
    }
  }
  manifests.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  return manifests;
}

export function findLaneByWorktree(lanesDir, worktreeRoot) {
  if (!lanesDir || !worktreeRoot) return null;
  const realTarget = resolveNearestRealpath(worktreeRoot);
  const lanes = listLaneManifests(lanesDir);
  for (const lane of lanes) {
    if (lane.worktreePath && resolveNearestRealpath(lane.worktreePath) === realTarget) {
      return lane;
    }
  }
  return null;
}

export function readVerifyReceipt(lanesDir, laneKey) {
  if (!lanesDir || !laneKey) return null;
  const p = getVerifyReceiptPath(lanesDir, laneKey);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function writeVerifyReceipt(lanesDir, laneKey, receipt) {
  if (!lanesDir || !laneKey) return;
  atomicWriteJson(getVerifyReceiptPath(lanesDir, laneKey), receipt);
}

function escapeRegex(str) {
  return str.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern) {
  const norm = normalizeRelPath(pattern);
  if (!norm) return /^$/;

  const hasWildcard = /[*?]/.test(norm);
  if (!hasWildcard) {
    // Exact file OR directory prefix match
    return new RegExp(`^${escapeRegex(norm)}(?:/.*)?$`);
  }

  let regexStr = "^";
  let i = 0;
  while (i < norm.length) {
    if (norm[i] === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") {
        regexStr += "(?:.*/)?";
        i += 3;
      } else if (i > 0 && norm[i - 1] === "/") {
        // Already consumed preceding '/'; replace trailing '/' with optional '(/.*)?'
        regexStr = regexStr.slice(0, -1) + "(?:/.*)?";
        i += 2;
      } else {
        regexStr += ".*";
        i += 2;
      }
    } else if (norm[i] === "*") {
      regexStr += "[^/]*";
      i += 1;
    } else if (norm[i] === "?") {
      regexStr += "[^/]";
      i += 1;
    } else {
      regexStr += escapeRegex(norm[i]);
      i += 1;
    }
  }
  regexStr += "$";
  return new RegExp(regexStr);
}

export function matchGlob(pattern, relPath) {
  const normPath = normalizeRelPath(relPath);
  if (!normPath) return false;
  return globToRegExp(pattern).test(normPath);
}

export function matchesAnyGlob(patterns, relPath) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return patterns.some((p) => matchGlob(p, relPath));
}

function extractStaticSegments(pattern) {
  const norm = normalizeRelPath(pattern);
  const segs = norm ? norm.split("/") : [];
  const staticPrefix = [];
  for (const seg of segs) {
    if (/[*?]/.test(seg)) break;
    staticPrefix.push(seg);
  }
  return { norm, segs, staticPrefix, hasWildcard: /[*?]/.test(norm) };
}

function extractConcreteExtension(pattern) {
  const lastSeg = normalizeRelPath(pattern).split("/").pop() || "";
  if (!lastSeg || lastSeg === "**") return null;
  const dotIdx = lastSeg.lastIndexOf(".");
  if (dotIdx <= 0) return null;
  const ext = lastSeg.slice(dotIdx);
  return /[*?]/.test(ext) ? null : ext.toLowerCase();
}

export function patternsOverlap(patternA, patternB) {
  const a = extractStaticSegments(patternA);
  const b = extractStaticSegments(patternB);
  if (!a.norm || !b.norm) return false;
  if (a.norm === b.norm) return true;

  // Compare static leading directory segments up to the shorter prefix
  const minPrefix = Math.min(a.staticPrefix.length, b.staticPrefix.length);
  for (let i = 0; i < minPrefix; i += 1) {
    if (a.staticPrefix[i] !== b.staticPrefix[i]) {
      return false;
    }
  }

  // Both concrete paths (no wildcards): overlap iff one is equal or a parent dir of the other
  if (!a.hasWildcard && !b.hasWildcard) {
    return matchGlob(a.norm, b.norm) || matchGlob(b.norm, a.norm);
  }

  // One concrete, one glob: check directly
  if (!a.hasWildcard) {
    return matchGlob(b.norm, a.norm) || b.norm.startsWith(`${a.norm}/`);
  }
  if (!b.hasWildcard) {
    return matchGlob(a.norm, b.norm) || a.norm.startsWith(`${b.norm}/`);
  }

  // If both specify concrete non-wildcard extensions (e.g. *.ts vs *.md) and neither ends with **,
  // different concrete extensions cannot overlap.
  const extA = extractConcreteExtension(a.norm);
  const extB = extractConcreteExtension(b.norm);
  if (extA && extB && extA !== extB) {
    return false;
  }

  // If neither pattern contains **, they must have identical segment counts to match a common file
  const hasDoubleStarA = a.segs.includes("**") || a.norm.includes("**");
  const hasDoubleStarB = b.segs.includes("**") || b.norm.includes("**");
  if (!hasDoubleStarA && !hasDoubleStarB && a.segs.length !== b.segs.length) {
    return false;
  }

  // If one has a longer static prefix than the other, verify the shorter glob can actually reach it
  if (a.staticPrefix.length > b.staticPrefix.length) {
    const sample = `${a.staticPrefix.join("/")}/${extA ? `sample${extA}` : "sample"}`;
    if (!hasDoubleStarB && b.segs.length <= a.staticPrefix.length) {
      return matchGlob(b.norm, a.staticPrefix.join("/"));
    }
    return matchGlob(b.norm, sample) || matchGlob(b.norm, a.staticPrefix.join("/"));
  }
  if (b.staticPrefix.length > a.staticPrefix.length) {
    const sample = `${b.staticPrefix.join("/")}/${extB ? `sample${extB}` : "sample"}`;
    if (!hasDoubleStarA && a.segs.length <= b.staticPrefix.length) {
      return matchGlob(a.norm, b.staticPrefix.join("/"));
    }
    return matchGlob(a.norm, sample) || matchGlob(a.norm, b.staticPrefix.join("/"));
  }

  return true;
}

export function findOverlappingLanes(lanes, candidatePatterns, excludeLaneId = null) {
  const conflicts = [];
  if (!Array.isArray(candidatePatterns) || candidatePatterns.length === 0) {
    return conflicts;
  }
  for (const lane of lanes) {
    if (!lane || lane.laneId === excludeLaneId || lane.status === "merged" || lane.status === "removed") {
      continue;
    }
    const owned = Array.isArray(lane.ownedPaths) ? lane.ownedPaths : [];
    for (const cand of candidatePatterns) {
      for (const existing of owned) {
        if (patternsOverlap(cand, existing)) {
          conflicts.push({
            laneId: lane.laneId,
            branch: lane.branch,
            candidatePattern: cand,
            existingPattern: existing
          });
        }
      }
    }
  }
  return conflicts;
}

export function parseOwnedPathsInput(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(",");
  const cleaned = [];
  for (const item of items) {
    const norm = normalizeRelPath(String(item).trim());
    if (!norm) continue;
    if (norm.split("/").includes("..")) {
      throw new Error(`Invalid ownedPaths pattern "${item}": must not contain ".."`);
    }
    cleaned.push(norm);
  }
  return Array.from(new Set(cleaned));
}
