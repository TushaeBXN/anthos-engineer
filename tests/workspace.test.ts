import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runTurn, type Agent } from "../agent/loop.js";
import { resolveModel } from "../agent/models.js";
import type { Reply, ToolResult } from "../agent/types.js";
import { UsageTracker } from "../agent/usage.js";
import type { ExecOptions, Workspace } from "../agent/workspace.js";
import { tools } from "../tools/index.js";

/**
 * A workspace that keeps files in memory and records commands instead of running them. If a tool
 * skipped the workspace and used the disk, the real folder would change or the tool would see nothing.
 */
function memoryWorkspace(files: Record<string, string>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-ws-"))); // stays empty
  const ran: string[] = [];
  const rel = (file: string) => path.relative(root, path.resolve(root, file));
  const workspace: Workspace = {
    root,
    resolve: (file) => path.resolve(root, file),
    readFile: async (file) => {
      const text = files[rel(file)];
      if (text === undefined) throw new Error(`ENOENT: ${file}`);
      return text;
    },
    writeFile: async (file, content) => void (files[rel(file)] = content),
    size: async (file) => files[rel(file)]?.length ?? null,
    exists: async (file) => rel(file) in files,
    glob: async (pattern) => Object.keys(files).filter((f) => pattern === "**/*" || path.matchesGlob(f, pattern)),
    exec: async (file: string, args: string[], _options: ExecOptions) => {
      ran.push([file, ...args].join(" "));
      return { stdout: "ran in the workspace", stderr: "", code: 0, timedOut: false, setAside: "", hint: "" };
    },
  };
  return { workspace, files, ran, root };
}

const USAGE = { inputTokens: 1, cachedTokens: 0, outputTokens: 1 };

describe("workspace — every tool that touches files or runs commands goes through it", () => {
  test("read, write, edit, glob, grep, bash and verify act on the workspace, not the disk", async () => {
    const { workspace, files, ran, root } = memoryWorkspace({
      "src/a.ts": "export const a = 1;\n",
      "package.json": JSON.stringify({ scripts: { test: "node --test" } }),
    });
    const calls = [
      { id: "1", name: "read", input: { path: "src/a.ts" } },
      { id: "2", name: "edit", input: { path: "src/a.ts", old_string: "a = 1", new_string: "a = 2" } },
      { id: "3", name: "write", input: { path: "src/b.ts", content: "export const b = 1;\n" } },
      { id: "4", name: "glob", input: { pattern: "src/*.ts" } },
      { id: "5", name: "grep", input: { pattern: "const b" } },
      { id: "6", name: "bash", input: { command: "npm run build" } },
      { id: "7", name: "verify", input: {} },
    ];
    const replies: Reply[] = [
      { text: "", toolCalls: calls, usage: USAGE, stopped: "tools" },
      { text: "done", toolCalls: [], usage: USAGE, stopped: "done" },
    ];
    const received: unknown[] = [];
    const agent: Agent = {
      session: { send: async (input) => (received.push(input), replies.shift()!) },
      tools,
      policy: { version: 1, default: "allow", rules: [] },
      usage: new UsageTracker(resolveModel({})),
      screen: { say: () => {}, activity: () => {}, note: () => {}, working: () => {} },
      who: { agentId: "test", sessionId: "s1" },
      cwd: root,
      workspace,
      approve: async () => true,
      audit: () => {},
    };
    await runTurn("go", agent);
    const results = received[1] as ToolResult[];
    const out = (id: string) => results.find((r) => r.id === id)!.output;

    assert.match(out("1"), /a = 1/, "read from the workspace");
    assert.equal(files["src/a.ts"], "export const a = 2;\n", "edit changed the workspace");
    assert.equal(files["src/b.ts"], "export const b = 1;\n", "write created it in the workspace");
    assert.match(out("4"), /src\/a\.ts\nsrc\/b\.ts/, "glob listed the workspace");
    assert.match(out("5"), /src\/b\.ts:1: export const b = 1;/, "grep searched the workspace");
    assert.match(out("6"), /ran in the workspace/);
    assert.ok(ran.includes("/bin/sh -c npm run build"), "bash ran through the workspace");
    assert.ok(ran.includes("npm test"), "verify ran its tests through the workspace");
    assert.deepEqual(fs.readdirSync(root), [], "nothing touched the real folder");
  });
});
