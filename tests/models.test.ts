import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseModelTarget, resolveModel, type ForgeRc } from "../agent/models.js";
import { createAgent } from "../agent/start.js";
import { runCommand } from "../cli/commands.js";

const ollama: ForgeRc = { provider: "ollama", model: "forge-deepseek", context: 32768, baseUrl: "http://localhost:11434/v1" };

test("~/.forgerc's model is used for its own provider", () => {
  const info = resolveModel({}, ollama);
  assert.strictEqual(info.provider, "ollama");
  assert.strictEqual(info.model, "forge-deepseek");
  assert.strictEqual(info.contextWindow, 32768);
});

test("FORGE_PROVIDER for another provider uses that provider's default model, not the saved one", () => {
  const info = resolveModel({ FORGE_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "test" }, ollama);
  assert.strictEqual(info.provider, "anthropic");
  assert.strictEqual(info.model, "claude-opus-5-5");
  assert.strictEqual(info.baseUrl, undefined);
  assert.strictEqual(info.weights, "closed");
  assert.notStrictEqual(info.contextWindow, 32768);
});

test("FORGE_PROVIDER naming the saved provider keeps the saved model, in any case", () => {
  assert.strictEqual(resolveModel({ FORGE_PROVIDER: "Ollama" }, ollama).model, "forge-deepseek");
});

test("FORGE_MODEL still wins over everything", () => {
  assert.strictEqual(resolveModel({ FORGE_PROVIDER: "anthropic", FORGE_MODEL: "claude-sonnet-5-5" }, ollama).model, "claude-sonnet-5-5");
});

test("anthos provider defaults to local anthos-v2:latest on Ollama with no key", () => {
  const info = resolveModel({ FORGE_PROVIDER: "anthos" }, {});
  assert.strictEqual(info.provider, "anthos");
  assert.strictEqual(info.model, "anthos-v2:latest");
  assert.strictEqual(info.weights, "open");
  assert.strictEqual(info.runs, "local");
  assert.strictEqual(info.baseUrl, "http://localhost:11434/v1");
  assert.strictEqual(info.keyEnv, null);
  assert.deepEqual(info.price, { input: 0, output: 0 });
  assert.deepEqual(parseModelTarget("anthos"), { provider: "anthos" });
  assert.deepEqual(parseModelTarget("anthos/anthos-v2:latest"), { provider: "anthos", model: "anthos-v2:latest" });
});

test("parseModelTarget splits provider/model without breaking slashes inside model IDs", () => {
  assert.deepEqual(parseModelTarget("claude-sonnet-5-5"), { model: "claude-sonnet-5-5" });
  assert.deepEqual(parseModelTarget("anthropic"), { provider: "anthropic" });
  assert.deepEqual(parseModelTarget("anthropic/claude-haiku-4-5"), { provider: "anthropic", model: "claude-haiku-4-5" });
  assert.deepEqual(parseModelTarget("openrouter/qwen/qwen3-coder"), { provider: "openrouter", model: "qwen/qwen3-coder" });
  assert.deepEqual(parseModelTarget("ollama/hf.co/user/model:q4"), { provider: "ollama", model: "hf.co/user/model:q4" });
  assert.deepEqual(parseModelTarget("qwen/qwen3-coder"), { model: "qwen/qwen3-coder" });
});

test("live /model switching carries summary, preserves spend, and rolls back cleanly on missing keys", async () => {
  const savedProvider = process.env["FORGE_PROVIDER"];
  const savedModel = process.env["FORGE_MODEL"];
  const savedAnthropic = process.env["ANTHROPIC_API_KEY"];
  const savedOpenAI = process.env["OPENAI_API_KEY"];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forge-switch-"));
  try {
    process.env["FORGE_PROVIDER"] = "ollama";
    process.env["FORGE_MODEL"] = "forge-deepseek";
    delete process.env["ANTHROPIC_API_KEY"];
    delete process.env["OPENAI_API_KEY"];

    const agent = createAgent(dir, {
      screen: { say: () => {}, activity: () => {}, note: () => {}, working: () => {} },
      ask: async () => "no",
    });

    // Missing OPENAI_API_KEY fails without altering the active Ollama session.
    await assert.rejects(agent.switchModel("openai/gpt-4o"), /OPENAI_API_KEY/);
    assert.equal(agent.usage.model.provider, "ollama");
    assert.equal(agent.usage.model.model, "forge-deepseek");

    // Seed a fake compactable session to verify summary carry-over into Anthropic.
    process.env["ANTHROPIC_API_KEY"] = "sk-ant-test";
    let compactedCalled = false;
    agent.session = {
      send: async () => ({ text: "", toolCalls: [], usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 }, stopped: "done" }),
      compact: async () => {
        compactedCalled = true;
        return {
          summary: "Fixed bug in a.ts",
          carried: "[Summary]\nFixed bug in a.ts",
          usage: { inputTokens: 100, cachedTokens: 0, outputTokens: 50 },
          fallback: false,
        };
      },
    };

    const res = await runCommand("/model anthropic/claude-sonnet-5-5", {
      agent,
      reset: () => {},
      lastText: () => "",
    });
    assert.equal(compactedCalled, true);
    assert.equal(res.handled, true);
    assert.equal(res.result?.refreshStatus, true);
    assert.equal(agent.usage.model.provider, "anthropic");
    assert.equal(agent.usage.model.model, "claude-sonnet-5-5");
    assert.equal(agent.usage.inputTokens, 100);
    assert.ok(agent.usage.contextUsed > 0);
  } finally {
    if (savedProvider === undefined) delete process.env["FORGE_PROVIDER"]; else process.env["FORGE_PROVIDER"] = savedProvider;
    if (savedModel === undefined) delete process.env["FORGE_MODEL"]; else process.env["FORGE_MODEL"] = savedModel;
    if (savedAnthropic === undefined) delete process.env["ANTHROPIC_API_KEY"]; else process.env["ANTHROPIC_API_KEY"] = savedAnthropic;
    if (savedOpenAI === undefined) delete process.env["OPENAI_API_KEY"]; else process.env["OPENAI_API_KEY"] = savedOpenAI;
  }
});
