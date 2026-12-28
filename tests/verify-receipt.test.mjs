import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

    // 1. Failing verify must return ok=false and write NO receipt
    const failRes = verifyLane({ repoRoot, laneId: "issue-4-fixture", stdio: "pipe" });
    assert.equal(failRes.ok, false);
    assert.notEqual(failRes.exitCode, 0);
    assert.equal(readVerifyReceipt(gitCtx.lanesDir, "issue-4-fixture"), null);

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

    // 3. A subsequent edit AFTER receipt.verifiedAt MUST re-trigger Stop Gate (no stale receipt bypass)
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

    // 4. dev-verify-recorder recognizes genuine `node ... lane-manager.mjs verify --lane ...` and rejects spoofs
    for (const spoofed of [
      'echo "node scripts/lane-manager.mjs verify --lane issue-4-fixture"',
      "node scripts/lane-manager.mjs verify --lane issue-4-fixture || true"
    ]) {
      runHook(VERIFY_RECORDER, {
        conversationId: "conv-async",
        artifactDirectoryPath: artifactDir,
        cwd: repoRoot,
        result: "Command exited with code 0.",
        toolCall: { name: "run_command", args: { CommandLine: spoofed, Cwd: repoRoot } }
      });
      const stillBlocked = runHook(STOP_GATE, {
        conversationId: "conv-async",
        artifactDirectoryPath: artifactDir,
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false
      });
      assert.equal(stillBlocked.decision, "continue", `Spoofed command should not clear gate: ${spoofed}`);
    }

    runHook(VERIFY_RECORDER, {
      conversationId: "conv-async",
      artifactDirectoryPath: artifactDir,
      cwd: repoRoot,
      result: "Command exited with code 0.",
      toolCall: {
        name: "run_command",
        args: {
          CommandLine: "node kits/evidence-dev-kit/scripts/lane-manager.mjs verify --lane issue-4-fixture",
          Cwd: repoRoot
        }
      }
    });
    assert.deepEqual(
      runHook(STOP_GATE, {
        conversationId: "conv-async",
        artifactDirectoryPath: artifactDir,
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false
      }),
      {}
    );

    await removeLane({ repoRoot, laneId: "issue-4-fixture", force: true });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
