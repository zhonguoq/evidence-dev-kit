import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const KIT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));

function extractFrontmatter(markdown) {
  const match = /^---\n([\s\S]*?)\n---/.exec(markdown);
  assert.ok(match, "Expected YAML frontmatter in verifier.md");
  return match[1];
}

function extractToolsList(frontmatter) {
  const toolsBlock = /^tools:\n((?:  - [^\n]+\n?)+)/m.exec(frontmatter);
  assert.ok(toolsBlock, "Expected tools list in verifier.md frontmatter");
  return toolsBlock[1]
    .trim()
    .split("\n")
    .map((line) => line.replace(/^\s*-\s*/, "").trim());
}

test("verifier subagent declares valid Antigravity read-only tools (view_file, never read_file) and stays synced", () => {
  const rootPath = resolve(KIT_DIR, "agents/verifier.md");
  const mirrorPath = resolve(KIT_DIR, ".agents/agents/verifier.md");
  const rootContent = readFileSync(rootPath, "utf8");
  const mirrorContent = readFileSync(mirrorPath, "utf8");

  assert.equal(mirrorContent, rootContent, ".agents/agents/verifier.md must mirror agents/verifier.md");

  const fm = extractFrontmatter(rootContent);
  assert.match(fm, /^commandExecutionPolicy:\s*sandbox$/m);
  assert.match(fm, /^inheritMcp:\s*false$/m);
  assert.match(fm, /^subagent:\s*true$/m);

  const tools = extractToolsList(fm);
  assert.ok(tools.includes("view_file"), "verifier must declare canonical Antigravity tool view_file");
  assert.ok(tools.includes("run_command"), "verifier must declare run_command for sandboxed diff/checks");
  assert.ok(tools.includes("send_message"), "verifier must declare send_message");
  assert.equal(tools.includes("read_file"), false, "verifier must not declare unregistered tool read_file");

  for (const writeTool of [
    "write_file",
    "write_to_file",
    "edit_file",
    "replace_file_content",
    "multi_replace_file_content"
  ]) {
    assert.equal(tools.includes(writeTool), false, `read-only verifier must not declare ${writeTool}`);
  }
});
