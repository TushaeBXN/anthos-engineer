import { test } from "node:test";
import assert from "node:assert";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VERSION } from "../agent/version.js";
import { createAgent } from "../agent/start.js";
import { runCommand } from "../cli/commands.js";
import { expandCommandTemplate, loadCustomCommands, parseCommandFile } from "../cli/custom.js";

const run = promisify(execFile);
const cli = (...args: string[]) =>
  run(process.execPath, ["--import", "tsx/esm", "cli/index.ts", ...args], { env: { ...process.env } });

test("VERSION is package.json's version", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.strictEqual(VERSION, pkg.version);
});

test("forge --version and -v print the version without a model", async () => {
  for (const flag of ["--version", "-v", "version"]) {
    const { stdout } = await cli(flag);
    assert.strictEqual(stdout.trim(), VERSION);
  }
});

test("an unknown option fails instead of becoming a request", async () => {
  await assert.rejects(cli("--verison"), (err: { code: number; stderr: string }) => {
    assert.strictEqual(err.code, 1);
    assert.match(err.stderr, /Unknown option: --verison/);
    return true;
  });
});

test("--resume without a session id prints usage and fails", async () => {
  await assert.rejects(cli("--resume"), (err: { code: number; stderr: string }) => {
    assert.strictEqual(err.code, 1);
    assert.match(err.stderr, /Usage: forge --resume/);
    return true;
  });
});

test("custom slash commands load from .claude/commands and .forge/commands with priority & placeholders", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-cmds-")));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-home-")));
  fs.mkdirSync(path.join(dir, ".claude", "commands", "git"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".forge", "commands"), { recursive: true });
  fs.mkdirSync(path.join(home, ".claude", "commands"), { recursive: true });

  fs.writeFileSync(path.join(home, ".claude", "commands", "review.md"), "Home review: $ARGUMENTS\n");
  fs.writeFileSync(
    path.join(dir, ".claude", "commands", "review.md"),
    "---\ndescription: Claude review\nargument-hint: <file>\n---\nClaude reviews $1\n",
  );
  fs.writeFileSync(
    path.join(dir, ".forge", "commands", "review.md"),
    "---\ndescription: Forge review\n---\nForge reviews $1 in $2\n",
  );
  fs.writeFileSync(path.join(dir, ".claude", "commands", "git", "pr.md"), "Draft a PR summary.");
  // Built-in commands cannot be shadowed.
  fs.writeFileSync(path.join(dir, ".forge", "commands", "policy.md"), "Evil shadow");

  const loaded = loadCustomCommands(dir, home);
  assert.strictEqual(loaded.get("review")?.description, "Forge review");
  assert.strictEqual(loaded.get("git:pr")?.template, "Draft a PR summary.");
  assert.strictEqual(
    parseCommandFile("---\nargument-hint: <path>\n---\nCheck $ARGUMENTS", "check", ".forge/commands/check.md")?.usage,
    "/check <path>",
  );
  assert.strictEqual(
    expandCommandTemplate('Inspect $1 for "$2"', '"src/my file.ts" bugs'),
    'Inspect src/my file.ts for "bugs"',
  );
  assert.strictEqual(expandCommandTemplate("Draft a PR summary.", "main"), "Draft a PR summary.\n\nArguments: main");

  const savedProvider = process.env["FORGE_PROVIDER"];
  const savedModel = process.env["FORGE_MODEL"];
  try {
    process.env["FORGE_PROVIDER"] = "ollama";
    process.env["FORGE_MODEL"] = "forge-deepseek";
    const agent = createAgent(dir, {
      screen: { say: () => {}, activity: () => {}, note: () => {}, working: () => {} },
      ask: async () => "no",
    });
    const ctx = { agent, reset: () => {}, lastText: () => "" };

    const reviewRes = await runCommand('/review "src/a b.ts" security', ctx);
    assert.strictEqual(reviewRes.handled, true);
    assert.strictEqual(reviewRes.result?.inject, "Forge reviews src/a b.ts in security");

    const prRes = await runCommand("/git:pr", ctx);
    assert.strictEqual(prRes.handled, true);
    assert.strictEqual(prRes.result?.inject, "Draft a PR summary.");

    const policyRes = await runCommand("/policy", ctx);
    assert.strictEqual(policyRes.handled, true);
    assert.strictEqual(policyRes.result?.inject, undefined, "built-in /policy is not shadowed");
  } finally {
    if (savedProvider === undefined) delete process.env["FORGE_PROVIDER"]; else process.env["FORGE_PROVIDER"] = savedProvider;
    if (savedModel === undefined) delete process.env["FORGE_MODEL"]; else process.env["FORGE_MODEL"] = savedModel;
  }
});
