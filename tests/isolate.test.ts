import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isolatedCopy } from "../agent/isolate.js";
import { sandboxStatus } from "../agent/sandbox.js";
import { runTurn, type Agent } from "../agent/loop.js";
import { resolveModel } from "../agent/models.js";
import type { Reply, ToolCall, ToolResult } from "../agent/types.js";
import { UsageTracker } from "../agent/usage.js";
import type { ForgePolicy } from "../policy/schema.js";
import { tools } from "../tools/index.js";

// Copies are recorded in Forge's own folder; npm test points FORGE_HOME at a path that can't be written.
process.env["FORGE_HOME"] = fs.mkdtempSync(path.join(os.tmpdir(), "forge-home-"));

function project(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-proj-")));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1;\n");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

/** Everything in a folder, path → content, so a project can be compared before and after. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, full)] = fs.readFileSync(full, "utf8");
  }
  return out;
}

const USAGE = { inputTokens: 1, cachedTokens: 0, outputTokens: 1 };
const ALLOW_ALL: ForgePolicy = {
  version: 1,
  default: "deny",
  rules: [
    { id: "files", resource: "filesystem", operation: "*", target: "**", effect: "allow" },
    { id: "shell", resource: "shell", operation: "*", target: "*", effect: "allow" },
    { id: "git", resource: "git", operation: "*", target: "*", effect: "allow" },
  ],
};

function isolatedAgent(dir: string, calls: ToolCall[]) {
  const copy = isolatedCopy(dir);
  const replies: Reply[] = [
    { text: "", toolCalls: calls, usage: USAGE, stopped: "tools" },
    { text: "done", toolCalls: [], usage: USAGE, stopped: "done" },
  ];
  const received: unknown[] = [];
  const agent: Agent = {
    session: { send: async (input) => (received.push(input), replies.shift()!) },
    tools,
    policy: ALLOW_ALL,
    usage: new UsageTracker(resolveModel({})),
    screen: { say: () => {}, activity: () => {}, note: () => {}, working: () => {} },
    who: { agentId: "test", sessionId: "s1" },
    cwd: copy.copy,
    workspace: copy.workspace,
    approve: async () => true,
    audit: () => {},
  };
  return { copy, agent, results: () => received[1] as ToolResult[] };
}

describe("isolated sessions — the tools work in a copy", () => {
  test("the copy has the project's files and its .git, and is a different folder", () => {
    const dir = project();
    const copy = isolatedCopy(dir);
    assert.notEqual(copy.copy, dir);
    assert.equal(copy.project, dir);
    assert.equal(copy.workspace.root, copy.copy);
    assert.equal(copy.workspace.isolatedFrom, dir);
    assert.equal(fs.readFileSync(path.join(copy.copy, "src/a.ts"), "utf8"), "export const a = 1;\n");
    assert.ok(fs.existsSync(path.join(copy.copy, ".git", "HEAD")));
    if (process.platform === "darwin") assert.equal(copy.method, "clone");
  });

  test("where cp can't clone, a plain copy works too", () => {
    const dir = project();
    const copy = isolatedCopy(dir, "win32");
    assert.equal(copy.method, "copy");
    assert.equal(fs.readFileSync(path.join(copy.copy, "src/a.ts"), "utf8"), "export const a = 1;\n");
  });

  test("edits, new files and commands change the copy; the project stays exactly as it was", async () => {
    const dir = project();
    const before = snapshot(dir);
    const { copy, agent, results } = isolatedAgent(dir, [
      { id: "1", name: "edit", input: { path: "src/a.ts", old_string: "a = 1", new_string: "a = 2" } },
      { id: "2", name: "write", input: { path: "src/b.ts", content: "export const b = 1;\n" } },
      { id: "3", name: "bash", input: { command: "echo built > out.txt && rm src/a.ts.bak 2>/dev/null; echo ok" } },
    ]);
    await runTurn("go", agent);

    assert.ok(results().every((r) => !r.isError), JSON.stringify(results()));
    assert.equal(fs.readFileSync(path.join(copy.copy, "src/a.ts"), "utf8"), "export const a = 2;\n");
    assert.equal(fs.readFileSync(path.join(copy.copy, "src/b.ts"), "utf8"), "export const b = 1;\n");
    assert.equal(fs.readFileSync(path.join(copy.copy, "out.txt"), "utf8"), "built\n");
    assert.deepEqual(snapshot(dir), before, "the project didn't change");
  });

  test("a command in the copy can't write to the project: the sandbox holds it to the copy", { skip: !sandboxStatus().active && "no OS sandbox here" }, async () => {
    // The sandbox lets commands write in the temp folders, so this project must be outside them,
    // like a real one: here, inside the folder the tests run from.
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), ".forge-test-isolate-")));
    try {
      fs.mkdirSync(path.join(dir, "src"));
      fs.writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1;\n");
      const before = snapshot(dir);
      const { agent, results } = isolatedAgent(dir, [
        { id: "1", name: "bash", input: { command: `echo escaped > "${dir}/src/a.ts"` } },
      ]);
      await runTurn("go", agent);
      assert.equal(results()[0]!.isError, true, results()[0]!.output);
      assert.deepEqual(snapshot(dir), before, "the project didn't change");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("write and edit can't reach the project by its full path: it means the copy, and outside the copy is refused", async () => {
    const dir = project();
    const before = snapshot(dir);
    const outside = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-out-"))), "x.txt");
    const { copy, agent, results } = isolatedAgent(dir, [
      { id: "1", name: "edit", input: { path: path.join(dir, "src/a.ts"), old_string: "a = 1", new_string: "a = 3" } },
      { id: "2", name: "write", input: { path: outside, content: "x" } },
    ]);
    await runTurn("go", agent);
    assert.equal(results()[0]!.isError, false, results()[0]!.output);
    assert.equal(fs.readFileSync(path.join(copy.copy, "src/a.ts"), "utf8"), "export const a = 3;\n", "the edit went to the copy");
    assert.equal(results()[1]!.isError, true);
    assert.match(results()[1]!.output, /isolated session: Forge writes only inside its copy/);
    assert.equal(fs.existsSync(outside), false);
    assert.deepEqual(snapshot(dir), before, "the project didn't change");
  });

  test("git push is refused in an isolated session, even when the policy allows it", async () => {
    const dir = project();
    const { agent, results } = isolatedAgent(dir, [{ id: "1", name: "bash", input: { command: "git push origin main" } }]);
    await runTurn("push", agent);
    const result = results()[0]!;
    assert.equal(result.isError, true);
    assert.match(result.output, /Push blocked: this is an isolated session/);
  });
});
