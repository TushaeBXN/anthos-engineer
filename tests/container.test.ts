import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { containerSession, findDocker, type ContainerSession } from "../agent/container.js";
import { runTurn, type Agent } from "../agent/loop.js";
import { resolveModel } from "../agent/models.js";
import type { Reply, ToolCall, ToolResult } from "../agent/types.js";
import { UsageTracker } from "../agent/usage.js";
import type { ForgePolicy } from "../policy/schema.js";
import { tools } from "../tools/index.js";

// Copies are recorded in Forge's own folder; npm test points FORGE_HOME at a path that can't be written.
process.env["FORGE_HOME"] = fs.mkdtempSync(path.join(os.tmpdir(), "forge-home-"));

// Runs against real Docker when it's here and running (CI's Ubuntu machines have it). The image is
// small enough for tests and has a shell; FORGE_TEST_IMAGE picks another.
const docker = findDocker();
const running = (() => {
  if (!docker) return false;
  try {
    execFileSync(docker, ["info"], { stdio: "ignore", timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
})();
const skip = !running && "Docker isn't running here";
const IMAGE = process.env["FORGE_TEST_IMAGE"] ?? "node:22-bookworm";

const sessions: ContainerSession[] = [];
after(async () => {
  for (const s of sessions) await s.close();
});

/** A project outside the temp folders, like a real one. */
function project(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), ".forge-test-container-")));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1;\n");
  return dir;
}

function start(dir: string, network = "on"): ContainerSession {
  const session = containerSession(dir, { FORGE_CONTAINER_IMAGE: IMAGE, FORGE_SANDBOX_NETWORK: network });
  sessions.push(session);
  return session;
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

async function turn(session: ContainerSession, calls: ToolCall[]): Promise<ToolResult[]> {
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
    cwd: session.copy,
    workspace: session.workspace,
    approve: async () => true,
    audit: () => {},
  };
  await runTurn("go", agent);
  return received[1] as ToolResult[];
}

describe("forge --container — commands run in a Docker container on the copy", { skip, timeout: 300_000 }, () => {
  test("commands run in Linux, in the copy; files they write are in the copy; the project doesn't change", async () => {
    const dir = project();
    try {
      const session = start(dir);
      const results = await turn(session, [
        { id: "1", name: "bash", input: { command: "uname -s && pwd && cat src/a.ts && echo built > out.txt && git --version" } },
        { id: "2", name: "edit", input: { path: "src/a.ts", old_string: "a = 1", new_string: "a = 2" } },
        { id: "3", name: "bash", input: { command: "cat src/a.ts" } },
      ]);
      assert.equal(results[0]!.isError, false, results[0]!.output);
      assert.match(results[0]!.output, /^Linux\n/);
      assert.match(results[0]!.output, new RegExp(session.copy.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.match(results[0]!.output, /git version/);
      assert.equal(fs.readFileSync(path.join(session.copy, "out.txt"), "utf8"), "built\n", "a command's file is in the copy");
      assert.match(results[2]!.output, /a = 2/, "the container sees the file tools' edit");
      assert.equal(fs.readFileSync(path.join(dir, "src/a.ts"), "utf8"), "export const a = 1;\n", "the project didn't change");
      assert.equal(fs.existsSync(path.join(dir, "out.txt")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the project and the home folder aren't in the container", async () => {
    const dir = project();
    try {
      const session = start(dir);
      const results = await turn(session, [
        { id: "1", name: "bash", input: { command: `ls "${dir}"` } },
        { id: "2", name: "bash", input: { command: `ls "${process.env["HOME"]}"` } },
        { id: "3", name: "bash", input: { command: "id -u" } },
      ]);
      assert.equal(results[0]!.isError, true, "the project isn't mounted");
      assert.equal(results[1]!.isError, true, "the home folder isn't mounted");
      if (typeof process.getuid === "function") assert.match(results[2]!.output, new RegExp(`^${process.getuid()}`), "runs as you, not root");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sandboxNetwork off: the container has no network", async () => {
    const dir = project();
    try {
      const session = start(dir, "off");
      assert.equal(session.network, false);
      const results = await turn(session, [{ id: "1", name: "bash", input: { command: "getent hosts registry.npmjs.org" } }]);
      assert.equal(results[0]!.isError, true, results[0]!.output);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("git push is refused, and closing the session removes the container", async () => {
    const dir = project();
    try {
      const session = start(dir);
      const results = await turn(session, [{ id: "1", name: "bash", input: { command: "git push origin main" } }]);
      assert.match(results[0]!.output, /Push blocked: this is an isolated session/);
      await session.close();
      const names = execFileSync(docker!, ["ps", "--all", "--format", "{{.Names}}"], { encoding: "utf8" });
      assert.ok(!names.split("\n").includes(session.name), "the container is gone");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
