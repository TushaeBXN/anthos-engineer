import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { auditArgs, builtIn, isGitPush, scanPush } from "../agent/pushcheck.js";
import { runTurn, type Agent } from "../agent/loop.js";
import { resolveModel } from "../agent/models.js";
import type { Reply, ToolResult } from "../agent/types.js";
import { UsageTracker } from "../agent/usage.js";
import { tools } from "../tools/index.js";

// Fake keys are built at run time so this file holds nothing a secret scanner would flag.
const random = (n: number) => crypto.randomBytes(n).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, n);
const fakeAnthropicKey = () => ["sk", "ant", "api03"].join("-") + "-" + random(60);
const fakeGithubToken = () => "gh" + "p_" + random(36);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/** A repository with one pushed commit and a bare remote. */
function repo(): { cwd: string; remote: string } {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "forge-remote-"));
  git(remote, "init", "-q", "--bare");
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-push-")));
  git(cwd, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(cwd, "README.md"), "hello\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", "first");
  git(cwd, "remote", "add", "origin", remote);
  git(cwd, "push", "-q", "origin", "main");
  return { cwd, remote };
}

function commit(cwd: string, file: string, content: string): void {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", `add ${file}`);
}

describe("push check — what counts as a push", () => {
  test("git push in any form, alone, chained, or wrapped", () => {
    for (const command of [
      "git push",
      "git push origin main",
      "npm test && git push",
      "git -C sub push",
      "git -c x=y push -u origin b",
      "git --git-dir /tmp/repo.git push origin main",
      "env git push origin main",
      "GIT_TRACE=1 git push origin main",
      "/usr/bin/git push origin main",
      "timeout 10 git push",
      'sh -c "git push origin main"',
      'bash -lc "npm test && git push"',
      "eval git push",
      "echo origin | xargs git push",
    ]) {
      assert.equal(isGitPush(command), true, command);
    }
    for (const command of ["git status", "git log --grep push", "echo git push", "git commit -m push", 'sh -c "git status"']) {
      assert.equal(isGitPush(command), false, command);
    }
  });
});

describe("push check — scanning unpushed commits", () => {
  test("nothing unpushed: nothing to find", () => {
    const { cwd } = repo();
    assert.deepEqual(scanPush(cwd), { commits: 0, scanner: "built-in", findings: [] });
  });

  test("a key in an unpushed commit is found, and only its first characters are shown", () => {
    const { cwd } = repo();
    const key = fakeAnthropicKey();
    const token = fakeGithubToken();
    commit(cwd, "config.ts", `export const key = "${key}";\nexport const token = "${token}";\n`);
    const commits = git(cwd, "rev-list", "--branches", "--not", "--remotes").trim().split("\n");

    const found = builtIn(cwd, commits);
    assert.deepEqual(found.map((f) => f.kind).sort(), ["Anthropic API key", "GitHub token"]);
    for (const f of found) {
      assert.equal(f.file, "config.ts");
      assert.ok(!key.startsWith(f.preview.replace("****", "")) || f.preview.length < 10, "only a short preview");
      assert.ok(!f.preview.includes(key.slice(8)) && !f.preview.includes(token.slice(8)), "never the value");
    }

    const scan = scanPush(cwd)!;
    assert.equal(scan.commits, 1);
    assert.ok(scan.findings.length >= 1, `found by ${scan.scanner}`);
  });

  test("a key in a pushed commit is not this push's problem; a removed key still blocks until rewritten", () => {
    const { cwd } = repo();
    commit(cwd, "a.ts", `const k = "${fakeAnthropicKey()}";\n`);
    commit(cwd, "a.ts", "const k = process.env.KEY;\n");
    // Deleting the key in a later commit doesn't help: the earlier commit would still be sent.
    assert.ok(scanPush(cwd)!.findings.length >= 1);
  });

  test("not a repository: no check", () => {
    assert.equal(scanPush(fs.mkdtempSync(path.join(os.tmpdir(), "forge-norepo-"))), null);
  });
});

describe("push check — in the agent loop", () => {
  const USAGE = { inputTokens: 1, cachedTokens: 0, outputTokens: 1 };
  const push: Reply = { text: "", toolCalls: [{ id: "1", name: "bash", input: { command: "git push origin main" } }], usage: USAGE, stopped: "tools" };
  const done: Reply = { text: "ok", toolCalls: [], usage: USAGE, stopped: "done" };

  function agent(cwd: string, replies: Reply[], allowPush: boolean) {
    const received: unknown[] = [];
    const asked: string[] = [];
    const audit: string[] = [];
    const a: Agent = {
      session: { send: async (input) => (received.push(input), replies.shift()!) },
      tools,
      policy: {
        version: 1,
        default: "deny",
        rules: allowPush ? [{ id: "allow-push", resource: "git", operation: "push", target: "*", effect: "allow" }] : [],
      },
      usage: new UsageTracker(resolveModel({})),
      screen: { say: () => {}, activity: () => {}, note: () => {}, working: () => {} },
      who: { agentId: "test", sessionId: "s1" },
      cwd,
      approve: async (_label, reason) => (asked.push(reason), false),
      audit: (r) => audit.push(`${r.decision}: ${r.reason}`),
    };
    return { a, received, asked, audit };
  }

  test("a push with a key in it is blocked even when the policy allows pushing", async () => {
    const { cwd, remote } = repo();
    commit(cwd, "config.ts", `const key = "${fakeAnthropicKey()}";\n`);
    const before = git(remote, "rev-parse", "main");
    const { a, received, asked, audit } = agent(cwd, [push, done], true);
    await runTurn("push it", a);

    assert.equal(git(remote, "rev-parse", "main"), before, "nothing reached the remote");
    assert.deepEqual(asked, [], "not even offered for approval");
    const result = (received[1] as ToolResult[])[0]!;
    assert.equal(result.isError, true);
    assert.match(result.output, /Push blocked: .*secrets/);
    assert.match(result.output, /config\.ts/);
    assert.ok(audit.some((line) => /^deny: Push blocked/.test(line)), "recorded in the audit log");
  });

  test("a wrapped push (env git push) with a key in it is also blocked", async () => {
    const { cwd, remote } = repo();
    commit(cwd, "config.ts", `const key = "${fakeAnthropicKey()}";\n`);
    const before = git(remote, "rev-parse", "main");
    const wrappedPush: Reply = {
      text: "",
      toolCalls: [{ id: "1", name: "bash", input: { command: "env git push origin main" } }],
      usage: USAGE,
      stopped: "tools",
    };
    const { a, received, asked } = agent(cwd, [wrappedPush, done], true);
    await runTurn("push it", a);

    assert.equal(git(remote, "rev-parse", "main"), before, "nothing reached the remote");
    assert.deepEqual(asked, [], "not offered for approval");
    const result = (received[1] as ToolResult[])[0]!;
    assert.equal(result.isError, true);
    assert.match(result.output, /Push blocked: .*secrets/);
  });

  test("a clean push still asks, and the question says what was checked", async () => {
    const { cwd } = repo();
    commit(cwd, "b.ts", "export const b = 1;\n");
    const { a, asked } = agent(cwd, [push, done], false);
    await runTurn("push it", a);
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /Secret check: 1 unpushed commit\(s\), nothing found/);
  });
});

describe("auditArgs", () => {
  test("masks values under secret-sounding keys and known key formats, and keeps the rest", () => {
    const key = "sk-ant-" + "a".repeat(30);
    const logged = JSON.parse(auditArgs({ query: "select 1", apiKey: "abc", nested: { note: `use ${key} here`, password: "p" } }));
    assert.equal(logged.query, "select 1");
    assert.equal(logged.apiKey, "[masked]");
    assert.equal(logged.nested.password, "[masked]");
    assert.equal(logged.nested.note, "use [masked] here");
  });

  test("shortens long values and keeps a hash to match them by", () => {
    const logged = JSON.parse(auditArgs({ body: "x".repeat(5_000) }));
    assert.match(logged.body, /… \[5000 chars, sha256 [0-9a-f]{12}\]$/);
  });
});
