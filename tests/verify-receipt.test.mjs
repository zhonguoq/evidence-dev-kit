import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getGitContext, readVerifyReceipt } from "../scripts/lane-guard.mjs";
import { createLane, removeLane, verifyLane } from "../scripts/lane-manager.mjs";

const KIT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CHANGE_TRACKER = resolve(KIT_DIR, "scripts/dev-change-tracker.mjs");
const VERIFY_RECORDER = resolve(KIT_DIR, "scripts/dev-verify-recorder.mjs");
const STOP_GATE = resolve(KIT_DIR, "scripts/dev-stop-review-gate.mjs");
const LANE_MANAGER = resolve(KIT_DIR, "scripts/lane-manager.mjs");

function runHook(scriptPath, payload) {
  const stdout = execFileSync(process.execPath, [scriptPath], {
    cwd: KIT_DIR,
    input: JSON.stringify(payload),
    encoding: "utf8"
  });
  return JSON.parse(stdout);
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: repoDir, stdio: "ignore" });
}

function commitAll(dir, msg) {
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", msg], { cwd: dir, stdio: "ignore" });
}

test("lane-manager verify writes HEAD SHA receipt only on genuine exit 0 and satisfies receipt-aware Stop Gate", async () => {
  const base = mkdtempSync(join(tmpdir(), "edk-async-verify-"));
  const repoRoot = join(base, "repo");
  const wtRoot = join(base, "worktrees");
  const artifactDir = join(base, "artifacts");

  try {
    initGitRepo(repoRoot);
    mkdirSync(join(repoRoot, "src"), { recursive: true });
    writeFileSync(
      join(repoRoot, "package.json"),
      JSON.stringify({
        name: "verify-fixture",
        version: "1.0.0",
        scripts: {
          verify: "node -e 'const fs=require(\"node:fs\"); if(fs.readFileSync(\"src/flag.txt\",\"utf8\").trim()!==\"pass\") process.exit(1);'"
        }
      })
    );
    writeFileSync(join(repoRoot, "src/flag.txt"), "fail\n");
    commitAll(repoRoot, "initial fixture");

    const lane = createLane({
      repoRoot,
      laneId: "issue-4-fixture",
      issueNumber: 4,
      ownedPaths: ["src/**"],
      worktreeRoot: wtRoot
    });

    const gitCtx = getGitContext(lane.worktreePath);

    // 1. Failing verify (programmatic AND CLI) must exit non-zero and write NO receipt
    const failRes = verifyLane({ repoRoot, laneId: "issue-4-fixture", stdio: "pipe" });
    assert.equal(failRes.ok, false);
    assert.notEqual(failRes.exitCode, 0);
    assert.equal(readVerifyReceipt(gitCtx.lanesDir, "issue-4-fixture"), null);

    const cliFail = spawnSync(
      process.execPath,
      [LANE_MANAGER, "verify", "--repo", repoRoot, "--lane", "issue-4-fixture", "--json"],
      { encoding: "utf8" }
    );
    assert.notEqual(cliFail.status, 0);
    assert.equal(readVerifyReceipt(gitCtx.lanesDir, "issue-4-fixture"), null);

    // Bare --lane without a value must fail loudly rather than silently verifying main
    const cliBareLane = spawnSync(
      process.execPath,
      [LANE_MANAGER, "verify", "--repo", repoRoot, "--lane", "--json"],
      { encoding: "utf8" }
    );
    assert.notEqual(cliBareLane.status, 0);
    assert.match(cliBareLane.stderr, /Missing value for "--lane"/);

    // Simulate an edit inside the lane that sets dirty state
    writeFileSync(join(lane.worktreePath, "src/flag.txt"), "pass\n");
    commitAll(lane.worktreePath, "fix: make verify pass");
    runHook(CHANGE_TRACKER, {
      conversationId: "conv-async",
      artifactDirectoryPath: artifactDir,
      cwd: lane.worktreePath,
      toolCall: { name: "edit_file", args: { Path: join(lane.worktreePath, "src/flag.txt") } }
    });

    // Before verify: Stop Gate blocks
    const blockedBefore = runHook(STOP_GATE, {
      conversationId: "conv-async",
      artifactDirectoryPath: artifactDir,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false
    });
    assert.equal(blockedBefore.decision, "continue");

    // 2. Run `lane-manager.mjs verify --lane ...` directly via CLI (simulating async/terminal completion
    //    where PostToolUse dev-verify-recorder did NOT clear the dirty scratch file)
    await new Promise((r) => setTimeout(r, 15));
    const cliOut = execFileSync(
      process.execPath,
      [LANE_MANAGER, "verify", "--repo", repoRoot, "--lane", "issue-4-fixture", "--json"],
      { encoding: "utf8" }
    );
    const parsedCli = JSON.parse(cliOut);
    assert.equal(parsedCli.ok, true);
    assert.equal(parsedCli.exitCode, 0);
    const laneHead = getGitContext(lane.worktreePath).headSha;
    assert.equal(parsedCli.headSha, laneHead);

    const receipt = readVerifyReceipt(gitCtx.lanesDir, "issue-4-fixture");
    assert.ok(receipt);
    assert.equal(receipt.headSha, laneHead);

    // Receipt-aware Stop Gate now allows finishing even without PostToolUse hook clearing dirty flag
    assert.deepEqual(
      runHook(STOP_GATE, {
        conversationId: "conv-async",
        artifactDirectoryPath: artifactDir,
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false
      }),
      {}
    );

    // 3. Advancing HEAD after verification (new commit) MUST invalidate receipt and re-block Stop Gate
    writeFileSync(join(lane.worktreePath, "src/extra.txt"), "new commit\n");
    commitAll(lane.worktreePath, "chore: unverified commit after receipt");
    const blockedAfterNewCommit = runHook(STOP_GATE, {
      conversationId: "conv-async",
      artifactDirectoryPath: artifactDir,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false
    });
    assert.equal(blockedAfterNewCommit.decision, "continue");

    // Re-verify new HEAD so Stop Gate clears again, then verify subsequent edit re-blocks
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(verifyLane({ repoRoot, laneId: "issue-4-fixture", stdio: "pipe" }).ok, true);
    assert.deepEqual(
      runHook(STOP_GATE, {
        conversationId: "conv-async",
        artifactDirectoryPath: artifactDir,
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false
      }),
      {}
    );

    await new Promise((r) => setTimeout(r, 15));
    runHook(CHANGE_TRACKER, {
      conversationId: "conv-async",
      artifactDirectoryPath: artifactDir,
      cwd: lane.worktreePath,
      toolCall: { name: "edit_file", args: { Path: join(lane.worktreePath, "src/flag.txt") } }
    });
    const blockedAfterNewEdit = runHook(STOP_GATE, {
      conversationId: "conv-async",
      artifactDirectoryPath: artifactDir,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false
    });
    assert.equal(blockedAfterNewEdit.decision, "continue");

    await removeLane({ repoRoot, laneId: "issue-4-fixture", force: true });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("dev-verify-recorder blocks cross-lane receipt forgery, exit-code masking, and unresolvable --lane, while honoring quoted --lane", async () => {
  const base = mkdtempSync(join(tmpdir(), "edk-anti-spoof-"));
  const repoRoot = join(base, "repo");
  const wtRoot = join(base, "worktrees");
  const artifactDir = join(base, "artifacts");

  try {
    initGitRepo(repoRoot);
    mkdirSync(join(repoRoot, "src"), { recursive: true });
    writeFileSync(join(repoRoot, "src/a.txt"), "base\n");
    commitAll(repoRoot, "init");

    const brokenLane = createLane({
      repoRoot,
      laneId: "broken-lane",
      ownedPaths: ["src/**"],
      worktreeRoot: wtRoot
    });

    const lanesDir = getGitContext(repoRoot).lanesDir;

    // Mark broken-lane dirty
    runHook(CHANGE_TRACKER, {
      conversationId: "conv-spoof",
      artifactDirectoryPath: artifactDir,
      cwd: brokenLane.worktreePath,
      toolCall: { name: "edit_file", args: { Path: join(brokenLane.worktreePath, "src/a.txt") } }
    });

    // 1. Cross-lane forgery via echo + && npm run verify must NOT credit broken-lane
    runHook(VERIFY_RECORDER, {
      conversationId: "conv-spoof",
      artifactDirectoryPath: artifactDir,
      cwd: repoRoot,
      result: "Command exited with code 0.",
      toolCall: {
        name: "run_command",
        args: {
          CommandLine: 'echo "lane-manager.mjs verify --lane broken-lane" && npm run verify',
          Cwd: repoRoot
        }
      }
    });
    assert.equal(readVerifyReceipt(lanesDir, "broken-lane"), null);

    // 2. Exit-code masking variants must ALL be rejected
    for (const maskedCmd of [
      "node scripts/lane-manager.mjs verify --lane broken-lane || true",
      "node scripts/lane-manager.mjs verify --lane broken-lane || echo ok",
      "node scripts/lane-manager.mjs verify --lane broken-lane; echo ok",
      "node scripts/lane-manager.mjs verify --lane broken-lane | cat",
      'echo "node scripts/lane-manager.mjs verify --lane broken-lane"',
      "node scripts/lane-manager.mjs verify --lane nonexistent-lane"
    ]) {
      runHook(VERIFY_RECORDER, {
        conversationId: "conv-spoof",
        artifactDirectoryPath: artifactDir,
        cwd: repoRoot,
        result: "Command exited with code 0.",
        toolCall: { name: "run_command", args: { CommandLine: maskedCmd, Cwd: repoRoot } }
      });
      assert.equal(
        readVerifyReceipt(lanesDir, "broken-lane"),
        null,
        `Should not record receipt for spoofed/masked command: ${maskedCmd}`
      );
    }

    // Stop Gate must STILL block broken-lane
    assert.equal(
      runHook(STOP_GATE, {
        conversationId: "conv-spoof",
        artifactDirectoryPath: artifactDir,
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false
      }).decision,
      "continue"
    );

    // 3. Genuine quoted `--lane "broken-lane"` succeeds and clears Stop Gate
    runHook(VERIFY_RECORDER, {
      conversationId: "conv-spoof",
      artifactDirectoryPath: artifactDir,
      cwd: repoRoot,
      result: "Command exited with code 0.",
      toolCall: {
        name: "run_command",
        args: {
          CommandLine: 'node kits/evidence-dev-kit/scripts/lane-manager.mjs verify --lane "broken-lane"',
          Cwd: repoRoot
        }
      }
    });
    assert.ok(readVerifyReceipt(lanesDir, "broken-lane"));
    assert.deepEqual(
      runHook(STOP_GATE, {
        conversationId: "conv-spoof",
        artifactDirectoryPath: artifactDir,
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false
      }),
      {}
    );

    await removeLane({ repoRoot, laneId: "broken-lane", force: true });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
