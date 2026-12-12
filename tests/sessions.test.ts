import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listSessions, loadSession, saveSession, stateToTranscript } from "../agent/sessions.js";
import { createAgent } from "../agent/start.js";
import { runCommand } from "../cli/commands.js";

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-sess-")));

describe("sessions — persistence", () => {
  test("save, list, and load by 'latest', full id, or unique prefix", () => {
    const dir = tmp();
    saveSession(dir, {
      version: 1,
      id: "aaaa1111-0000",
      provider: "ollama",
      model: "forge-deepseek",
      updatedAt: "2026-12-10T10:00:00.000Z",
      preview: "first task",
      usage: { inputTokens: 100, cachedTokens: 0, outputTokens: 20, contextUsed: 120, contextFloor: 0, billedUsd: 0, hasPricedUsage: true },
      state: { providerFormat: "openai", carry: "", messages: [{ role: "user", content: "first task" }] },
    });
    saveSession(dir, {
      version: 1,
      id: "bbbb2222-0000",
      provider: "anthropic",
      model: "claude-opus-5-5",
      updatedAt: "2026-12-11T10:00:00.000Z",
      preview: "second task",
      usage: { inputTokens: 200, cachedTokens: 0, outputTokens: 50, contextUsed: 250, contextFloor: 0, billedUsd: 0.002, hasPricedUsage: true },
      state: { providerFormat: "anthropic", carry: "", messages: [{ role: "user", content: "second task" }] },
    });

    const list = listSessions(dir);
    assert.deepEqual(list.map((s) => s.id), ["bbbb2222-0000", "aaaa1111-0000"]);
    assert.equal(loadSession(dir, "latest")?.id, "bbbb2222-0000");
    assert.equal(loadSession(dir, "aaaa1111-0000")?.preview, "first task");
    assert.equal(loadSession(dir, "aaaa")?.preview, "first task");
    assert.equal(loadSession(dir, "missing"), null);
  });

  test("empty sessions are not written to disk", () => {
    const dir = tmp();
    saveSession(dir, {
      version: 1,
      id: "empty-1",
      provider: "ollama",
      model: "forge-deepseek",
      updatedAt: "2026-12-11T10:00:00.000Z",
      preview: "",
      usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, contextUsed: 0, contextFloor: 0, billedUsd: 0, hasPricedUsage: true },
      state: { providerFormat: "openai", carry: "", messages: [] },
    });
    assert.deepEqual(listSessions(dir), []);
  });

  test("stateToTranscript converts Anthropic and OpenAI history cleanly", () => {
    const text = stateToTranscript({
      providerFormat: "anthropic",
      carry: "",
      messages: [
        { role: "user", content: [{ type: "text", text: "Fix bug" }] },
        { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Fixed it." }] },
      ],
    });
    assert.match(text, /User: Fix bug/);
    assert.match(text, /Assistant: Fixed it\./);
    assert.doesNotMatch(text, /hmm/);
  });
});

describe("sessions — agent save & resume", () => {
  test("agent.save() and /resume restore session id, usage, and state (including cross-provider fallback)", async () => {
    const savedProvider = process.env["FORGE_PROVIDER"];
    const savedModel = process.env["FORGE_MODEL"];
    const savedAnthropic = process.env["ANTHROPIC_API_KEY"];
    const dir = tmp();
    try {
      process.env["FORGE_PROVIDER"] = "ollama";
      process.env["FORGE_MODEL"] = "forge-deepseek";
      delete process.env["ANTHROPIC_API_KEY"];

      const io = {
        screen: { say: () => {}, activity: () => {}, note: () => {}, working: () => {} },
        ask: async () => "no" as const,
      };
      const agent1 = createAgent(dir, io);
      agent1.usage.addReply({ inputTokens: 300, cachedTokens: 0, outputTokens: 40 });
      agent1.session = {
        send: async () => ({ text: "", toolCalls: [], usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 }, stopped: "done" }),
        snapshot: () => ({
          providerFormat: "openai",
          carry: "",
          messages: [
            { role: "user", content: "find the bug" },
            { role: "assistant", content: "found it in loop.ts" },
          ],
        }),
      };
      agent1.save("find the bug");

      // Resume into a fresh agent with a different FORGE_PROVIDER (Anthropic) -> converts transcript safely.
      process.env["FORGE_PROVIDER"] = "anthropic";
      process.env["ANTHROPIC_API_KEY"] = "sk-ant-test";
      const agent2 = createAgent(dir, io);
      const res = await runCommand("/resume latest", { agent: agent2, reset: () => {}, lastText: () => "" });
      assert.equal(res.handled, true);
      assert.equal(res.result?.refreshStatus, true);
      assert.equal(agent2.who.sessionId, agent1.who.sessionId);
      assert.equal(agent2.usage.inputTokens, 300);
      assert.equal(agent2.usage.outputTokens, 40);
      assert.equal(agent2.usage.model.provider, "anthropic");
      const snap = agent2.session.snapshot?.();
      assert.equal(snap?.providerFormat, "anthropic");
      assert.match(snap?.carry ?? "", /found it in loop\.ts/);

      await assert.rejects(agent2.resume("does-not-exist"), /No saved session matching/);
    } finally {
      if (savedProvider === undefined) delete process.env["FORGE_PROVIDER"]; else process.env["FORGE_PROVIDER"] = savedProvider;
      if (savedModel === undefined) delete process.env["FORGE_MODEL"]; else process.env["FORGE_MODEL"] = savedModel;
      if (savedAnthropic === undefined) delete process.env["ANTHROPIC_API_KEY"]; else process.env["ANTHROPIC_API_KEY"] = savedAnthropic;
    }
  });
});
