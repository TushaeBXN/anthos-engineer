import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runTurn, type Agent } from "../agent/loop.js";
import { collect } from "../agent/providers/openai.js";
import { resolveModel } from "../agent/models.js";
import type { Reply, Session, ToolCall, ToolResult } from "../agent/types.js";
import { UsageTracker } from "../agent/usage.js";
import type { ForgePolicy } from "../policy/schema.js";
import { tools } from "../tools/index.js";

const POLICY: ForgePolicy = {
  version: 1,
  default: "deny",
  rules: [
    { id: "allow-reads", resource: "filesystem", operation: "read", target: "**", effect: "allow" },
    { id: "allow-src", resource: "filesystem", operation: "write", target: "src/**", effect: "allow" },
    { id: "deny-secrets", resource: "filesystem", operation: "write", target: "secrets/**", effect: "deny" },
  ],
};

const USAGE = { inputTokens: 100, cachedTokens: 0, outputTokens: 10 };
const call = (id: string, name: string, input: Record<string, unknown>): ToolCall => ({ id, name, input });
const wants = (...toolCalls: ToolCall[]): Reply => ({ text: "", toolCalls, usage: USAGE, stopped: "tools" });
const says = (text: string): Reply => ({ text, toolCalls: [], usage: USAGE, stopped: "done" });

/** A model that plays back scripted replies and records what it was sent. */
function script(replies: Reply[]): { session: Session; received: Array<string | ToolResult[]> } {
  const received: Array<string | ToolResult[]> = [];
  return {
    received,
    session: {
      async send(input) {
        received.push(input);
        const reply = replies.shift();
        if (!reply) throw new Error("The script ran out of replies");
        return reply;
      },
    },
  };
}

function agent(session: Session, overrides: Partial<Agent> = {}): Agent & { log: string[]; asked: string[] } {
  const log: string[] = [];
  const asked: string[] = [];
  return {
    session,
    tools,
    policy: POLICY,
    usage: new UsageTracker(resolveModel({})),
    screen: {
      say: (text) => log.push(`say: ${text}`),
      activity: (label, detail) => log.push(detail ? `${label} [${detail}]` : label),
      note: (text) => log.push(`note: ${text}`),
      working: () => {},
    },
    who: { agentId: "test", sessionId: "s1" },
    cwd: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-loop-"))),
    approve: async (label) => {
      asked.push(label);
      return false;
    },
    audit: () => {},
    log,
    asked,
    ...overrides,
  };
}

describe("runTurn", () => {
  test("a plain answer ends the turn after one request", async () => {
    const { session, received } = script([says("Hello.")]);
    const a = agent(session);
    assert.equal(await runTurn("hi", a), "Hello.");
    assert.deepEqual(received, ["hi"]);
    assert.deepEqual(a.log, ["say: Hello."]);
  });

  test("tool calls run, results go back, and the loop continues until the model stops", async () => {
    const { session, received } = script([
      wants(call("1", "write", { path: "src/a.ts", content: "one\ntwo\n" })),
      wants(call("2", "read", { path: "src/a.ts" })),
      says("Done."),
    ]);
    const a = agent(session);
    assert.equal(await runTurn("make a file", a), "Done.");

    assert.equal(fs.readFileSync(path.join(a.cwd, "src/a.ts"), "utf8"), "one\ntwo\n");
    const [, afterWrite, afterRead] = received as [string, ToolResult[], ToolResult[]];
    assert.deepEqual(afterWrite, [{ id: "1", output: "Created src/a.ts", isError: false }]);
    assert.match(afterRead[0].output, /1→one/);
    assert.deepEqual(a.log, ["Write src/a.ts [+2 −0]", "Read src/a.ts", "say: Done."]);
  });

  test("usage and changed lines are counted across the turn", async () => {
    const { session } = script([
      wants(call("1", "write", { path: "src/a.ts", content: "one\ntwo\n" })),
      wants(call("2", "edit", { path: "src/a.ts", old_string: "two", new_string: "2" })),
      says("Done."),
    ]);
    const a = agent(session);
    await runTurn("go", a);
    assert.equal(a.usage.inputTokens, 300);
    assert.deepEqual(a.usage.linesChanged, { added: 3, removed: 1, files: 1 });
  });

  test("a denied action never runs and the model is told why", async () => {
    const { session, received } = script([
      wants(call("1", "write", { path: "secrets/key.txt", content: "x" })),
      says("I cannot write there."),
    ]);
    const a = agent(session);
    await runTurn("go", a);

    assert.equal(fs.existsSync(path.join(a.cwd, "secrets/key.txt")), false);
    const result = (received[1] as ToolResult[])[0];
    assert.equal(result.isError, true);
    assert.match(result.output, /Not allowed by policy/);
    assert.deepEqual(a.asked, [], "a deny is final: the person is not asked");
  });

  test("an action with no rule asks the person; declined means it does not run", async () => {
    const { session, received } = script([
      wants(call("1", "write", { path: "docs/a.md", content: "x" })),
      says("Understood."),
    ]);
    const a = agent(session);
    await runTurn("go", a);

    assert.deepEqual(a.asked, ["Write docs/a.md"]);
    assert.equal(fs.existsSync(path.join(a.cwd, "docs/a.md")), false);
    assert.match((received[1] as ToolResult[])[0].output, /declined/);
  });

  test("an action with no rule runs once the person approves", async () => {
    const { session } = script([wants(call("1", "write", { path: "docs/a.md", content: "x" })), says("Done.")]);
    const a = agent(session, { approve: async () => true });
    await runTurn("go", a);
    assert.equal(fs.readFileSync(path.join(a.cwd, "docs/a.md"), "utf8"), "x");
  });

  test("every policy decision reaches the audit log", async () => {
    const audited: string[] = [];
    const { session } = script([wants(call("1", "write", { path: "secrets/k", content: "x" })), says("ok")]);
    await runTurn("go", agent(session, { audit: (r) => audited.push(`${r.decision}:${r.matchedRuleId}`) }));
    assert.deepEqual(audited, ["deny:deny-secrets"]);
  });

  test("the person's answer to an ask is audited too", async () => {
    const audited: string[] = [];
    const { session } = script([wants(call("1", "bash", { command: "echo hi" })), says("ok")]);
    await runTurn("go", agent(session, { approve: async () => true, audit: (r) => audited.push(`${r.request.operation}:${r.decision}:${r.reason}`) }));
    assert.deepEqual(audited, ["echo hi:allow:Approved by the user"]);
  });

  test("with no one at the keyboard, an ask is refused without asking and audited as such", async () => {
    const audited: string[] = [];
    const { session, received } = script([wants(call("1", "write", { path: "docs/a.md", content: "x" })), says("ok")]);
    const a = agent(session, { interactive: false, audit: (r) => audited.push(`${r.decision}:${r.reason}`) });
    await runTurn("go", a);

    assert.deepEqual(a.asked, [], "approve() is never called");
    assert.equal(fs.existsSync(path.join(a.cwd, "docs/a.md")), false);
    assert.deepEqual(audited, ["deny:Refused: no one was there to approve it"]);
    assert.match((received[1] as ToolResult[])[0].output, /no one is available/);
  });

  test("an empty reply gets one request for the answer, then a note instead of silence", async () => {
    const empty = says("");
    const { session, received } = script([empty, says("Here it is.")]);
    assert.equal(await runTurn("what is x?", agent(session)), "Here it is.");
    assert.match(String(received[1]), /You ended without replying[\s\S]*what is x\?/);

    const twice = script([says(""), says("  ")]);
    const a = agent(twice.session);
    assert.equal(await runTurn("what is x?", a), "");
    assert.deepEqual(a.log, ["note: The model ended without an answer."]);
  });

  test("several tool calls in one reply each get a result, in order", async () => {
    const { session, received } = script([
      wants(
        call("1", "write", { path: "src/a.ts", content: "a" }),
        call("2", "nope", {}),
        call("3", "read", {}),
        call("4", "read", { path: "src/missing.ts" }),
      ),
      says("ok"),
    ]);
    await runTurn("go", agent(session));
    const results = received[1] as ToolResult[];
    assert.deepEqual(results.map((r) => [r.id, r.isError]), [["1", false], ["2", true], ["3", true], ["4", true]]);
    assert.match(results[1].output, /no tool named "nope"/);
    assert.match(results[2].output, /Missing required input: path/);
    assert.match(results[3].output, /ENOENT/);
  });

  test("a tool's own failure is passed back as an error, not thrown", async () => {
    const { session, received } = script([
      wants(call("1", "edit", { path: "src/a.ts", old_string: "x", new_string: "y" })),
      says("ok"),
    ]);
    const a = agent(session);
    fs.mkdirSync(path.join(a.cwd, "src"));
    fs.writeFileSync(path.join(a.cwd, "src/a.ts"), "hello\n");
    await runTurn("go", a);
    assert.equal((received[1] as ToolResult[])[0].isError, true);
    assert.deepEqual(a.log, ["Edit src/a.ts [failed]", "say: ok"]);
  });

  test("a reply cut off mid tool call: nothing runs, and the model is told to take smaller steps", async () => {
    const cut: Reply = {
      text: "",
      toolCalls: [call("1", "write", { path: "src/a.ts", content: "half a fi" })],
      usage: USAGE,
      stopped: "cut_off",
    };
    const { session, received } = script([cut, says("ok")]);
    const a = agent(session);
    await runTurn("go", a);
    assert.equal(fs.existsSync(path.join(a.cwd, "src/a.ts")), false);
    assert.match((received[1] as ToolResult[])[0].output, /cut off/);
  });

  test("a reply cut off mid sentence is asked to continue", async () => {
    const cut: Reply = { text: "First half", toolCalls: [], usage: USAGE, stopped: "cut_off" };
    const { session, received } = script([cut, says("second half.")]);
    assert.equal(await runTurn("go", agent(session)), "second half.");
    assert.match(received[1] as string, /cut off/);
  });

  test("a refusal ends the turn", async () => {
    const refused: Reply = { text: "", toolCalls: [], usage: USAGE, stopped: "refused" };
    const { session, received } = script([refused]);
    const a = agent(session);
    await runTurn("go", a);
    assert.equal(received.length, 1);
    assert.deepEqual(a.log, ["note: The model declined this request."]);
  });

  test("the loop stops at the step limit instead of running forever", async () => {
    const forever: Session = { send: async () => wants(call("1", "glob", { pattern: "*" })) };
    const a = agent(forever, { maxSteps: 3 });
    await runTurn("go", a);
    assert.equal(a.usage.inputTokens, 300);
    assert.equal(a.log.at(-1), "note: Stopped: too many steps in one turn.");
  });

  test("the loop stops before the next request once the budget is spent", async () => {
    const { session, received } = script([wants(call("1", "glob", { pattern: "*" })), says("never sent")]);
    const a = agent(session);
    a.usage = new UsageTracker(resolveModel({}), 0.0001);
    await runTurn("go", a);
    assert.equal(received.length, 1);
    assert.match(a.log.at(-1) ?? "", /Budget reached/);
  });

  test("very long tool output is cut before it goes back to the model", async () => {
    const { session, received } = script([wants(call("1", "read", { path: "src/big.txt" })), says("ok")]);
    const a = agent(session);
    fs.mkdirSync(path.join(a.cwd, "src"));
    fs.writeFileSync(path.join(a.cwd, "src/big.txt"), "x".repeat(100_000));
    await runTurn("go", a);
    const output = (received[1] as ToolResult[])[0].output;
    assert.ok(output.length < 31_000);
    assert.match(output, /output cut/);
  });

  test("an already-aborted signal stops before calling the model", async () => {
    const { session, received } = script([says("never")]);
    const a = agent(session);
    const controller = new AbortController();
    controller.abort();
    const out = await runTurn("go", a, controller.signal);
    assert.equal(out, "");
    assert.equal(received.length, 0);
    assert.deepEqual(a.log, ["note: Cancelled."]);
  });

  test("a reply stopped by abort notes Cancelled and returns partial text", async () => {
    const aborted: Reply = { text: "partial ", toolCalls: [], usage: USAGE, stopped: "aborted" };
    const { session } = script([aborted]);
    const a = agent(session);
    const out = await runTurn("go", a);
    assert.equal(out, "partial ");
    assert.equal(a.log.at(-1), "note: Cancelled.");
  });

  test("aborting mid-tool-batch skips remaining tools and stops the loop", async () => {
    const controller = new AbortController();
    let secondRan = false;
    const tool1 = {
      name: "t1",
      description: "t1",
      inputSchema: { type: "object" as const, properties: {}, required: [] },
      access: () => ({ kind: "write" as const, path: "src/a.txt" }),
      label: () => "t1",
      run: async () => {
        controller.abort();
        return { output: "one" };
      },
    };
    const tool2 = {
      name: "t2",
      description: "t2",
      inputSchema: { type: "object" as const, properties: {}, required: [] },
      access: () => ({ kind: "write" as const, path: "src/b.txt" }),
      label: () => "t2",
      run: async () => {
        secondRan = true;
        return { output: "two" };
      },
    };
    const { session, received } = script([
      wants(call("1", "t1", {}), call("2", "t2", {})),
      says("never"),
    ]);
    const a = agent(session, { tools: [tool1, tool2] });
    await runTurn("go", a, controller.signal);
    assert.equal(secondRan, false);
    assert.equal(received.length, 1);
    assert.equal(a.log.at(-1), "note: Cancelled.");
  });

  test("collect() stops immediately when AbortSignal aborts mid-stream", async () => {
    const controller = new AbortController();
    async function* chunks() {
      yield { id: "c1", object: "chat.completion.chunk" as const, created: 1, model: "m", choices: [{ index: 0, delta: { content: "Hel" }, finish_reason: null }] };
      controller.abort();
      yield { id: "c2", object: "chat.completion.chunk" as const, created: 1, model: "m", choices: [{ index: 0, delta: { content: "lo" }, finish_reason: "stop" as const }] };
    }
    const streamed: string[] = [];
    const reply = await collect(chunks(), (d) => streamed.push(d), undefined, controller.signal);
    assert.equal(reply.stopped, "aborted");
    assert.equal(reply.text, "Hel");
    assert.deepEqual(streamed, ["Hel"]);
  });
});

describe("tool call order", () => {
  test("a read and a command after an edit in the same reply see the edited file", async () => {
    const policy: ForgePolicy = {
      ...POLICY,
      rules: [...POLICY.rules, { id: "allow-cat", resource: "shell", operation: "cat", target: "*", effect: "allow" }],
    };
    const { session, received } = script([
      wants(
        call("w", "write", { path: "src/a.txt", content: "new" }),
        call("r", "read", { path: "src/a.txt" }),
        call("b", "bash", { command: "cat src/a.txt" }),
      ),
      says("done"),
    ]);
    const a = agent(session, { policy });
    fs.mkdirSync(path.join(a.cwd, "src"));
    fs.writeFileSync(path.join(a.cwd, "src/a.txt"), "old");
    await runTurn("edit then check", a);
    const results = received[1] as ToolResult[];
    assert.deepEqual(results.map((r) => r.id), ["w", "r", "b"]);
    assert.match(results[1]!.output, /new/);
    assert.match(results[2]!.output, /new/);
    assert.doesNotMatch(results[2]!.output, /old/);
  });
});
