import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { detectContextWindow, resolveModel } from "../agent/models.js";
import { runDoctor, type Check } from "../agent/doctor.js";
import { openaiSession } from "../agent/providers/openai.js";

const MODEL = "nvidia_nim/nvidia/nemotron-3-ultra-550b-a55b";

/**
 * A stand-in for Free Claude Code's proxy: /v1/models lists Claude names by default and the real
 * model IDs with ?view=messages (src/free_claude_code/api/routes.py), with contextWindow; optional
 * proxy auth by bearer token.
 */
let server: http.Server;
let base = "";
let token: string | null = null;
const seen: Array<{ url?: string; auth?: string; body?: Record<string, unknown> }> = [];
before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
      res.setHeader("Content-Type", "application/json");
      if (token && req.headers.authorization !== `Bearer ${token}`) {
        res.statusCode = 401;
        return res.end(JSON.stringify({ detail: "unauthorized" }));
      }
      const model = (id: string, contextWindow?: number) => ({ object: "model", created: 0, owned_by: "free-claude-code", created_at: "", display_name: id, id, type: "model", ...(contextWindow ? { contextWindow } : {}) });
      if (req.url === "/v1/models") return res.end(JSON.stringify({ object: "list", data: [model("claude-opus-5-5")], first_id: null, has_more: false, last_id: null }));
      if (req.url === "/v1/models?view=messages") return res.end(JSON.stringify({ object: "list", data: [model(MODEL, 262144), model("groq/llama-3.3-70b-versatile", 131072)], first_id: null, has_more: false, last_id: null, default_model_id: MODEL }));
      if (req.url === "/v1/chat/completions") {
        res.setHeader("Content-Type", "text/event-stream");
        const chunk = (delta: object, finish: string | null = null) =>
          res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
        chunk({ role: "assistant", content: "Routed " });
        chunk({ content: "by FCC." }, "stop");
        return res.end("data: [DONE]\n\n");
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
after(() => server.close());

const doctor = (env: Record<string, string>) =>
  runDoctor({ cwd: fs.mkdtempSync(path.join(os.tmpdir(), "forge-fcc-")), env, mcp: false, engramUrl: "http://127.0.0.1:9" });
const find = (checks: Check[], name: string) => checks.find((c) => c.name === name)!;

describe("Free Claude Code (FCC) provider", () => {
  test("runs on this machine, but counts as hosted: it sends code on to other providers", () => {
    const info = resolveModel({ FORGE_PROVIDER: "fcc", FORGE_MODEL: MODEL });
    assert.equal(info.baseUrl, "http://127.0.0.1:8082/v1");
    assert.equal(info.runs, "hosted");
    assert.equal(info.price, null, "no price is guessed");
    assert.equal(info.apiKey, undefined);
  });

  test("with no model chosen, doctor lists FCC's real model IDs, not its Claude names", async () => {
    const m = find(await doctor({ FORGE_PROVIDER: "fcc", FORGE_BASE_URL: base }), "Model");
    assert.match(m.detail, /fcc has: nvidia_nim\/nvidia\/nemotron-3-ultra-550b-a55b, groq\/llama-3\.3-70b-versatile/);
    assert.doesNotMatch(m.detail, /claude-opus/);
  });

  test("doctor finds the model and reads its context window", async () => {
    const checks = await doctor({ FORGE_PROVIDER: "fcc", FORGE_MODEL: MODEL, FORGE_BASE_URL: base });
    assert.equal(find(checks, "API key").state, "ok");
    assert.equal(find(checks, "Model server").state, "ok");
    assert.equal(find(checks, "Context window").detail, "262,144 tokens");
    assert.match(find(checks, "Model").detail, /hosted: your code is sent to the provider/);
  });

  test("a model FCC doesn't offer names the ones it does", async () => {
    const s = find(await doctor({ FORGE_PROVIDER: "fcc", FORGE_MODEL: "nope/model", FORGE_BASE_URL: base }), "Model server");
    assert.equal(s.state, "fail");
    assert.match(s.detail, /It has: nvidia_nim/);
    assert.match(s.fix!, /Admin UI/);
  });

  test("with proxy auth on, a missing or wrong token is reported, the right one works", async () => {
    token = "proxy-secret";
    try {
      const wrong = find(await doctor({ FORGE_PROVIDER: "fcc", FORGE_MODEL: MODEL, FORGE_BASE_URL: base, FCC_API_KEY: "nope" }), "Model server");
      assert.equal(wrong.state, "fail");
      assert.match(wrong.detail, /rejected the key \(401\)/);
      const right = find(await doctor({ FORGE_PROVIDER: "fcc", FORGE_MODEL: MODEL, FORGE_BASE_URL: base, FCC_API_KEY: "proxy-secret" }), "Model server");
      assert.equal(right.state, "ok");
      assert.doesNotMatch(JSON.stringify(right), /proxy-secret/, "the token is never printed");
    } finally {
      token = null;
    }
  });

  test("FCC not running says how to start it", async () => {
    const s = find(await doctor({ FORGE_PROVIDER: "fcc", FORGE_MODEL: MODEL, FORGE_BASE_URL: "http://127.0.0.1:9/v1" }), "Model server");
    assert.match(s.fix!, /fcc-server/);
  });

  test("a conversation streams through FCC's chat endpoint", async () => {
    seen.length = 0;
    assert.equal(await detectContextWindow({ FORGE_PROVIDER: "fcc", FORGE_MODEL: MODEL, FORGE_BASE_URL: base }), 262144);
    const info = resolveModel({ FORGE_PROVIDER: "fcc", FORGE_MODEL: MODEL, FORGE_BASE_URL: base });
    const reply = await openaiSession(info.model, "Be brief.", [], info.baseUrl, info.apiKey).send("hi", () => {});
    assert.equal(reply.text, "Routed by FCC.");
    assert.equal(seen.find((r) => r.url === "/v1/chat/completions")!.body!["model"], MODEL);
  });
});
