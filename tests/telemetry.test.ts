import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Telemetry } from "../agent/telemetry.js";
import { runTurn, type Agent } from "../agent/loop.js";
import { resolveModel } from "../agent/models.js";
import type { Reply, Tool } from "../agent/types.js";
import { UsageTracker } from "../agent/usage.js";

const fresh = () => new Telemetry(fs.mkdtempSync(path.join(os.tmpdir(), "forge-telemetry-")));

test("telemetry directory is created lazily on first record", () => {
  const dir = path.join(os.tmpdir(), `forge-telemetry-lazy-${Date.now()}-${Math.random()}`);
  const t = new Telemetry(dir);
  assert.equal(fs.existsSync(dir), false);
  t.record("read", true, 2);
  assert.equal(fs.existsSync(path.join(dir, "telemetry.ndjson")), true);
});

test("circuit breaker is isolated per Agent session", async () => {
  const failingTool: Tool = {
    name: "flaky",
    description: "fails",
    inputSchema: { type: "object", properties: {}, required: [] },
    access: () => ({ kind: "none" }),
    label: () => "flaky",
    run: async () => ({ output: "boom", isError: true }),
  };
  const makeAgent = (replies: Reply[], logDir: string): Agent => ({
    session: { send: async () => replies.shift()! },
    tools: [failingTool],
    policy: { version: 1, default: "allow", rules: [] },
    usage: new UsageTracker(resolveModel({})),
    screen: { say: () => {}, activity: () => {}, note: () => {}, working: () => {} },
    who: { agentId: "forge", sessionId: logDir },
    cwd: os.tmpdir(),
    telemetry: new Telemetry(logDir),
    approve: async () => true,
    audit: () => {},
  });
  const call = (id: string): Reply => ({
    text: "",
    toolCalls: [{ id, name: "flaky", input: {} }],
    usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
    stopped: "tools",
  });
  const done: Reply = {
    text: "ok",
    toolCalls: [],
    usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
    stopped: "done",
  };

  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "forge-tel-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "forge-tel-b-"));
  const agentA = makeAgent([call("1"), call("2"), call("3"), done], dirA);
  await runTurn("trip A", agentA);
  assert.equal(agentA.telemetry!.isTripped("flaky"), true);

  let sessionBReceived = "";
  const agentB: Agent = {
    ...makeAgent([call("1"), done], dirB),
    session: {
      send: async (input) => {
        if (Array.isArray(input)) sessionBReceived = input[0]!.output;
        return input === "try B" ? call("1") : done;
      },
    },
  };
  await runTurn("try B", agentB);
  assert.equal(sessionBReceived, "boom", "session B ran the tool instead of seeing session A's tripped breaker");
  assert.equal(agentB.telemetry!.isTripped("flaky"), false);
});

test("three failures in a row trip the breaker; a success resets it", () => {
  const t = fresh();
  t.record("bash", false, 1, "exit 1");
  t.record("bash", false, 1, "exit 1");
  t.record("bash", true, 1);
  t.record("bash", false, 1, "exit 1");
  t.record("bash", false, 1, "exit 1");
  assert.equal(t.isTripped("bash"), false);
  t.record("bash", false, 1, "exit 1");
  assert.equal(t.isTripped("bash"), true);
});

test("refused calls never ran, so they don't trip the breaker", () => {
  const t = fresh();
  for (let i = 0; i < 5; i++) t.record("bash", false, 0, "unattended", true);
  assert.equal(t.isTripped("bash"), false, "an allowed command can still run after refusals");
  assert.match(t.summary(), /bash/);
});
