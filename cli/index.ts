#!/usr/bin/env node
/**
 * The forge command.
 *
 *   forge                 Start a conversation
 *   forge "<request>"     Do one thing and exit
 *   forge --isolated ...  Work in a copy of the project; the project doesn't change
 *   forge --container ... The same, with commands in a Docker container
 *   forge apply <copy>    Review an isolated session's changes and apply the ones you choose
 *   forge doctor          Check the setup
 *   forge policy          Ready-made policies for forge.policy.yaml
 *   forge init            Index the project, for find_dependents
 *   forge query <name>    Show what depends on a function or module
 *   forge --version       Show the version
 */
import fs from "node:fs";
import path from "node:path";
import { glob } from "glob";
import { runTurn } from "../agent/loop.js";
import { createAgent } from "../agent/start.js";
import { PROVIDERS, RC_PATH, detectContextWindow, resolveModel, writeRc } from "../agent/models.js";
import type { McpConnection } from "../agent/mcp.js";
import { confirm, printHeader, printStatus, prompt, statusLine, terminal } from "../agent/ui.js";
import { runCommand, type CommandContext } from "./commands.js";
import { VERSION } from "../agent/version.js";
import { isolatedCopy, type IsolatedCopy } from "../agent/isolate.js";
import { containerSession, type ContainerSession } from "../agent/container.js";

/** Set by --isolated or --container: the copy the tools work in. Otherwise they work in the current folder. */
let isolated: IsolatedCopy | undefined;
/** Set by --container: the container commands run in. */
let container: ContainerSession | undefined;
const root = () => isolated?.copy ?? process.cwd();
const newAgent = (mcp: McpConnection) => createAgent(root(), undefined, mcp.tools, isolated?.workspace);

/** Show what an isolated session changed, and apply what the person chooses. */
async function review(copy: string): Promise<void> {
  const { findChanges, diffOf, countLines, applyChange, projectOf } = await import("../agent/apply.js");
  const changes = findChanges(copy);
  const project = projectOf(copy);
  if (changes.length === 0) {
    terminal.note("No changes to apply: the session didn't change any files.");
    return;
  }
  console.log(`\n  Changes in the copy (${changes.length}), to apply to ${project}:`);
  for (const change of changes) {
    const lines = change.binary ? "binary" : (({ added, removed }) => `+${added} −${removed}`)(countLines(diffOf(copy, change)));
    const mark = change.kind === "added" ? "+" : change.kind === "deleted" ? "−" : "~";
    console.log(`  ${mark} ${change.path}  ${lines}${change.conflict ? "  ⚠ changed in your project too: won't be applied" : ""}`);
  }
  const applicable = changes.filter((c) => !c.conflict);
  if (!process.stdin.isTTY || applicable.length === 0) {
    terminal.note(`Nothing applied. To review and apply later: forge apply "${copy}"`);
    return;
  }
  const readline = await import("node:readline/promises");
  const ask = async (question: string) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question(question)).trim().toLowerCase();
    rl.close();
    return answer;
  };
  const how = await ask(`\n  Apply to ${project}?  a(ll) · c(hoose each) · n(one)  > `);
  const chosen: typeof changes = [];
  if (how === "a" || how === "all") chosen.push(...applicable);
  else if (how === "c" || how === "choose") {
    for (const change of applicable) {
      const diff = diffOf(copy, change).split("\n");
      console.log("\n" + diff.slice(0, 120).join("\n") + (diff.length > 120 ? `\n  … ${diff.length - 120} more lines` : ""));
      if (["y", "yes"].includes(await ask(`  Apply ${change.path}?  y · n  > `))) chosen.push(change);
    }
  }
  for (const change of chosen) terminal.note(applyChange(copy, change));
  const left = changes.length - chosen.length;
  terminal.note(chosen.length === 0
    ? `Nothing applied. To review again: forge apply "${copy}"`
    : left > 0 ? `${left} not applied. To review again: forge apply "${copy}"` : `All applied. The copy can be deleted: rm -rf "${path.dirname(copy)}"`);
}

/** Say where the session's changes are, since they aren't in the project. */
function isolatedNote(when: "start" | "end"): void {
  if (!isolated) return;
  if (when === "start") {
    terminal.note(`Isolated: working in a copy of this project (${isolated.method === "clone" ? "an APFS clone" : "a copy"}). Your files won't change.`);
    terminal.note(`Copy: ${isolated.copy}`);
    if (container) terminal.note(`Container: commands run in ${container.name} (${container.image}), internet ${container.network ? "on" : "off"}`);
    return;
  }
  if (container) void container.close();
}

const HELP = `
  forge                          Start a conversation
  forge --continue ["<request>"] Resume the most recent conversation
  forge --resume <id> ["<req>"]  Resume a specific saved session
  forge "<request>"              Do one thing and exit
  forge --isolated ["<request>"] Work in a copy of the project: your files don't change
  forge --container ["<request>"] The same, with commands in a Docker container
  forge apply <copy>             Review an isolated session's changes and apply the ones you choose
  forge doctor [--json]          Check the setup and say how to fix what's wrong
  forge providers                List providers and the key each needs
  forge policy                   List the ready-made policies
  forge policy use <name>        Write one to forge.policy.yaml in this folder
  forge serve [--port N]         Run Forge as a gRPC service (grpc/forge.proto)
  forge init                     Index the project
  forge query <name>             Show what depends on a function or module
  forge config set <key> <val>   Save a setting to ~/.forgerc
  forge config get               Show the current ~/.forgerc
  forge --version                Show the version

  Keys: provider  model  baseUrl  budget  context  priceInput  priceOutput  repoMap  compactAt
        sandbox (auto|on|off)  sandboxNetwork (on|off)  containerImage
  Example: forge config set provider ollama
           forge config set model forge-deepseek
`;

/** Start the MCP servers in ~/.forge/mcp.json and .forge/mcp.json, and say how each went. */
async function startMcp(): Promise<McpConnection> {
  const { connectMcp } = await import("../agent/mcp.js");
  const mcp = await connectMcp(process.cwd(), {
    trust: process.stdin.isTTY ? (q) => confirm(`${q}?`) : undefined,
    serverCwd: isolated?.copy,
  });
  for (const s of mcp.servers) {
    terminal.note(`MCP ${s.name}: ${s.state === "connected" ? `${s.tools} tools` : `${s.state} — ${s.detail}`}`);
  }
  return mcp;
}

/** One request, then exit. */
async function once(request: string, resumeTarget?: string): Promise<void> {
  await detectContextWindow();
  const mcp = await startMcp();
  isolatedNote("start");
  try {
    const agent = newAgent(mcp);
    try {
      if (resumeTarget) {
        const saved = await agent.resume(resumeTarget);
        terminal.note(`Resumed ${saved.id.slice(0, 8)} (${saved.provider} / ${saved.model}): ${saved.preview}`);
      }
      await runTurn(request, agent);
      try { agent.save(request); } catch { /* persistence must never fail a turn */ }
      printStatus(agent.usage);
    } finally {
      await agent.close();
    }
  } finally {
    await mcp.close();
    isolatedNote("end");
  }
  if (isolated) await review(isolated.copy);
}

/** A conversation: read a line, run a turn, show the status line, repeat. */
async function chat(resumeTarget?: string): Promise<void> {
  await detectContextWindow();
  const mcp = await startMcp();
  isolatedNote("start");
  try {
    await conversation(mcp, resumeTarget);
  } finally {
    await mcp.close();
    isolatedNote("end");
  }
  if (isolated) await review(isolated.copy);
}

async function conversation(mcp: McpConnection, resumeTarget?: string): Promise<void> {
  let agent = newAgent(mcp);
  if (resumeTarget) {
    const saved = await agent.resume(resumeTarget);
    terminal.note(`Resumed ${saved.id.slice(0, 8)} (${saved.provider} / ${saved.model}): ${saved.preview}`);
  }
  let lastText = "";

  const ctx: CommandContext = {
    get agent() { return agent; },
    reset() {
      const old = agent;
      agent = newAgent(mcp);
      lastText = "";
      void old.close();
    },
    lastText() { return lastText; },
  };

  printHeader(statusLine(agent.usage));

  let activeTurn: AbortController | null = null;
  const onSigint = () => {
    if (activeTurn) {
      activeTurn.abort();
      return;
    }
    process.exit(130);
  };
  process.on("SIGINT", onSigint);
  try {
    while (true) {
      const line = await prompt();
      if (line === null || line.trim() === "exit" || line.trim() === "quit") break;
      if (line.trim() === "") continue;

      const { handled, result } = await runCommand(line, ctx);
      if (handled) {
        if (result?.exit) break;
        if (result?.refreshStatus) printStatus(agent.usage);
        if (!result?.inject) continue;
        // /compact injects a summary as the next user message.
        activeTurn = new AbortController();
        try {
          lastText = await runTurn(result.inject, agent, activeTurn.signal);
          try { agent.save(line); } catch { /* persistence must never fail a turn */ }
        } finally {
          activeTurn = null;
        }
        printStatus(agent.usage);
        continue;
      }

      activeTurn = new AbortController();
      try {
        lastText = await runTurn(line, agent, activeTurn.signal);
        try { agent.save(line); } catch { /* persistence must never fail a turn */ }
      } finally {
        activeTurn = null;
      }
      printStatus(agent.usage);
    }
  } finally {
    process.off("SIGINT", onSigint);
    await agent.close();
  }
}

async function init(): Promise<void> {
  const { resetDb } = await import("../model/events.js");
  const { resetGraph, getGraph } = await import("../model/graph.js");
  const { initFromFiles } = await import("../model/incremental.js");
  const { TypeScriptExtractor } = await import("../model/typescript/ts-extractor.js");

  resetDb();
  resetGraph();
  const files = await glob("**/*.{ts,tsx,mts,cts}", {
    ignore: ["node_modules/**", "dist/**", ".forge/**", "**/*.d.ts"],
  });
  if (files.length === 0) {
    console.log("\n  No TypeScript files found.\n");
    return;
  }

  await initFromFiles(files, new TypeScriptExtractor());
  const graph = getGraph();
  console.log(`\n  Indexed ${files.length} files: ${graph.nodeCount()} functions and modules, ${graph.edgeCount()} links.\n`);
}

/** forge serve [--port N] [--host H]: run Forge as a gRPC service. */
async function serve(args: string[]): Promise<void> {
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const { startServer } = await import("../grpc/server.js");
  const host = flag("--host") ?? "127.0.0.1";
  // Started once for the whole server. No one can approve a project's servers here, so only trusted ones start.
  const { connectMcp } = await import("../agent/mcp.js");
  await detectContextWindow();
  const mcp = await connectMcp(process.cwd());
  for (const s of mcp.servers) console.log(`  MCP ${s.name}: ${s.state === "connected" ? `${s.tools} tools` : `${s.state} — ${s.detail}`}`);
  const certFile = process.env["FORGE_GRPC_CERT"];
  const keyFile = process.env["FORGE_GRPC_KEY"];
  if (Boolean(certFile) !== Boolean(keyFile)) throw new Error("Set both FORGE_GRPC_CERT and FORGE_GRPC_KEY for TLS, or neither.");
  const tls = certFile && keyFile ? { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) } : undefined;
  const insecure = ["1", "true", "on"].includes((process.env["FORGE_GRPC_INSECURE"] ?? "").toLowerCase());
  const token = process.env["FORGE_GRPC_TOKEN"] || undefined;
  const { port } = await startServer({ host, port: Number(flag("--port") ?? 50051), token, tls, insecure, extraTools: mcp.tools });
  const notes = [tls ? "TLS" : "", token ? "token required" : ""].filter(Boolean).join(", ");
  console.log(`\n  Forge gRPC server on ${host}:${port}${notes ? ` (${notes})` : ""}`);
  console.log("  Protocol: grpc/forge.proto. Press Ctrl+C to stop.\n");
}

/** Every provider Forge knows, the key each needs, and whether that key is set. Keys are never printed. */
function providers(): void {
  let current = "";
  try {
    current = resolveModel().provider;
  } catch {
    // No model chosen yet; nothing to mark.
  }
  console.log("");
  for (const [name, p] of Object.entries(PROVIDERS)) {
    const key = p.keyEnv
      ? p.keyOptional && !process.env[p.keyEnv] ? `${p.keyEnv} (only when remote)` : `${p.keyEnv} ${process.env[p.keyEnv] ? "(set)" : "(not set)"}`
      : "no key needed";
    const mark = name === current ? "▶" : " ";
    console.log(`  ${mark} ${name.padEnd(11)} ${`${p.weights} · ${p.runs}`.padEnd(18)} ${key.padEnd(38)} ${p.note ?? ""}`);
  }
  console.log(`
  Any other OpenAI-compatible server:
    forge config set provider <name>   forge config set baseUrl <url>   export FORGE_API_KEY=...

  Switch:  forge config set provider openrouter
           forge config set model <model-name>
`);
}

/** forge doctor [--json] [--no-mcp]: check the setup. Exits 1 when something must be fixed. */
async function doctor(args: string[]): Promise<void> {
  const { runDoctor, formatChecks } = await import("../agent/doctor.js");
  const checks = await runDoctor({ cwd: process.cwd(), mcp: !args.includes("--no-mcp") });
  console.log(args.includes("--json") ? JSON.stringify(checks, null, 2) : formatChecks(checks));
  if (checks.some((c) => c.state === "fail")) process.exitCode = 1;
}

/**
 * forge policy                       list the ready-made policies
 * forge policy show <name>           print one
 * forge policy use <name> [--force]  write it to ./forge.policy.yaml (an existing file is kept as .bak)
 */
async function policyCommand(args: string[]): Promise<void> {
  const fs = (await import("node:fs")).default;
  const path = (await import("node:path")).default;
  const { PRESETS, preset } = await import("../policy/presets.js");
  const file = path.join(process.cwd(), "forge.policy.yaml");
  const [sub, name] = args;

  if (sub === undefined || sub === "list") {
    console.log("");
    for (const p of PRESETS) console.log(`  ${p.name.padEnd(16)} ${p.summary}`);
    console.log(`\n  ${fs.existsSync(file) ? "This folder has a forge.policy.yaml." : "This folder has no forge.policy.yaml, so Forge asks before every action."}`);
    console.log("  Use one:  forge policy use workspace-write\n  See one:  forge policy show read-only\n");
    return;
  }
  const chosen = name ? preset(name) : undefined;
  if (!chosen) throw new Error(`Choose one of: ${PRESETS.map((p) => p.name).join(", ")}`);
  if (sub === "show") return void console.log(chosen.yaml);
  if (sub !== "use") throw new Error(`Unknown policy subcommand: ${sub}. Use "use" or "show".`);

  if (fs.existsSync(file)) {
    if (!args.includes("--force")) throw new Error(`This folder already has a forge.policy.yaml. Add --force to replace it (the old one is kept as forge.policy.yaml.bak).`);
    fs.copyFileSync(file, `${file}.bak`);
  }
  fs.writeFileSync(file, chosen.yaml, "utf8");
  console.log(`\n  Wrote ${file}: ${chosen.name}.\n  ${chosen.summary}${args.includes("--force") ? "\n  The old policy is in forge.policy.yaml.bak." : ""}\n`);
}

async function query(name: string): Promise<void> {
  const { findDependents } = await import("../tools/project.js");
  const result = await findDependents.run({ name }, process.cwd());
  console.log(`\n${result.output.replace(/^/gm, "  ")}\n`);
  if (result.isError) process.exitCode = 1;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let resumeTarget: string | undefined;
  let isolatedFlag: string | undefined;

  while (argv[0] === "--isolated" || argv[0] === "--container" || argv[0] === "--continue" || argv[0] === "-c" || argv[0] === "--resume") {
    const flag = argv.shift()!;
    if (flag === "--isolated" || flag === "--container") {
      isolatedFlag = flag;
    } else if (flag === "--continue" || flag === "-c") {
      resumeTarget = "latest";
    } else if (flag === "--resume") {
      if (!argv[0] || argv[0].startsWith("-")) throw new Error("Usage: forge --resume <session-id>");
      resumeTarget = argv.shift()!;
    }
  }

  if (isolatedFlag) {
    if (argv[0] !== undefined && !argv[0].includes(" ") && ["init", "providers", "doctor", "policy", "serve", "config", "query", "apply"].includes(argv[0])) {
      throw new Error(`${isolatedFlag} is for conversations and requests, not "forge ${argv[0]}".`);
    }
    if (isolatedFlag === "--container") {
      terminal.note("Starting a container (the first time downloads its image)…");
      container = containerSession(process.cwd());
      isolated = container;
    } else {
      isolated = isolatedCopy(process.cwd());
    }
  }
  if (resumeTarget && argv[0] !== undefined && !argv[0].includes(" ") && ["init", "providers", "doctor", "policy", "serve", "config", "query", "apply"].includes(argv[0])) {
    throw new Error(`--continue / --resume is for conversations and requests, not "forge ${argv[0]}".`);
  }
  const [command, ...rest] = argv;

  if (command === undefined) return chat(resumeTarget);
  if (command === "help" || command === "--help" || command === "-h") return console.log(HELP);
  if (command === "version" || command === "--version" || command === "-v") return console.log(VERSION);
  // An unknown option is a typo, not a request: don't send it to the model.
  if (command.startsWith("-")) throw new Error(`Unknown option: ${command}. Run "forge help" for the list.`);
  if (command === "init") return init();
  if (command === "apply") {
    if (!rest[0]) throw new Error('Usage: forge apply <copy>  (the folder an isolated session printed)');
    return review(path.resolve(rest.join(" ")));
  }
  if (command === "providers") return providers();
  if (command === "doctor") return doctor(rest);
  if (command === "policy") return policyCommand(rest);
  if (command === "serve") return serve(rest);
  if (command === "config") {
    const [sub, key, ...vals] = rest;
    if (sub === "get" || sub === undefined) {
      const fs = await import("node:fs");
      const text = fs.default.existsSync(RC_PATH) ? fs.default.readFileSync(RC_PATH, "utf8") : "(no ~/.forgerc yet)";
      console.log(`\n  ${RC_PATH}\n\n${text.replace(/^/gm, "  ")}`);
      return;
    }
    if (sub === "set") {
      if (!key || vals.length === 0) throw new Error("Usage: forge config set <key> <value>");
      const val = vals.join(" ");
      const numKeys = new Set(["budget", "context", "priceInput", "priceOutput", "repoMap", "compactAt"]);
      writeRc({ [key]: numKeys.has(key) ? Number(val) : val });
      console.log(`\n  Saved ${key}=${val} to ${RC_PATH}\n`);
      return;
    }
    throw new Error(`Unknown config subcommand: ${sub}. Use "get" or "set".`);
  }
  if (command === "query") {
    if (rest.length === 0) throw new Error("Usage: forge query <name>");
    return query(rest.join(" "));
  }
  // "forge change <request>" is the old spelling of "forge <request>".
  const request = (command === "change" ? rest : [command, ...rest]).join(" ");
  if (request === "") throw new Error('Usage: forge "<request>"');
  return once(request, resumeTarget);
}

main().catch((err) => {
  console.error(`\n  ${(err as Error).message}\n`);
  process.exit(1);
});
