/** Puts the pieces together: model, tools, policy, usage and screen. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { recordDecision } from "../policy/audit.js";
import type { Workspace } from "./workspace.js";
import type { Access } from "../policy/check.js";
import { loadPolicy } from "../policy/parser.js";
import { makeToolSet } from "../tools/index.js";
import { Telemetry } from "./telemetry.js";
import { UndoStack } from "./undo.js";
import { estimateTokens } from "./compaction.js";
import type { Agent } from "./loop.js";
import { detectContextWindow, parseModelTarget, repoMapBudget, resolveChildModel, resolveModel, type ModelInfo } from "./models.js";
import { buildRepoMap } from "./repomap.js";
import { loadSession, saveSession, type SavedSession } from "./sessions.js";
import { loadAgentTypes, makeTaskTool } from "./subagents.js";
import { anthropicSession } from "./providers/anthropic.js";
import { openaiSession } from "./providers/openai.js";
import type { Session, SessionState, Tool, ToolSpec } from "./types.js";
import { confirm, terminal, type Screen } from "./ui.js";
import { UsageTracker } from "./usage.js";

const SYSTEM_PROMPT = `You are Forge, a software engineering agent built by Anthos Intelligence. You work in the user's project through tools.

How to work:
- Look before you change. Use glob and grep to find code, and read a file before you edit it.
- Make the smallest change that does the job. Use edit for existing files; use write only for new files.
- After changing code, run verify and fix what it reports.
- Some actions need the user's approval, and some are forbidden by the project's policy. If an action is declined or not allowed, do not try to get around it; say what happened.
- When you finish, say what you changed in a few plain sentences.`;

/** Files that hold a project's own instructions for agents. The first one found is used. */
const INSTRUCTION_FILES = ["FORGE.md", "AGENTS.md", "CLAUDE.md"];

export interface CreatedAgent extends Agent {
  undo: UndoStack;
  /** Switch the active provider/model mid-session, carrying a summary of the conversation forward. */
  switchModel(target: string): Promise<{ model: ModelInfo; carried: boolean }>;
  /** Persist the current session state to `<workspace>/.forge/sessions/`. */
  save(preview?: string): void;
  /** Restore a saved session (`"latest"` or an ID / unique prefix) into this agent. */
  resume(idOrLatest?: string): Promise<SavedSession>;
  /** Stop any running background tools started during this session. */
  close(): Promise<void>;
}

/** Where output goes and who answers approval questions. Defaults to the terminal. */
export interface AgentIO {
  screen: Screen;
  ask(label: string, reason: string): Promise<"yes" | "no" | "always">;
}

/** extraTools: tools from outside Forge, such as MCP servers, added after Forge's own. */
/** workspace: where the tools work, when not cwd itself (an isolated copy, agent/isolate.ts); cwd is then its root. */
export function createAgent(cwd = process.cwd(), io?: AgentIO, extraTools: Tool[] = [], workspace?: Workspace): CreatedAgent {
  const model = resolveModel();
  const budget = Number(process.env["FORGE_BUDGET_USD"]);
  const alwaysAllowed = new Set<string>();
  const undo = new UndoStack();
  const toolSet = makeToolSet(undo);
  const tools = [...toolSet.tools, ...extraTools];
  const system = systemPrompt(cwd);
  // Sub-agents can run in parallel; their approval questions still go to the person one at a time.
  let approvals: Promise<unknown> = Promise.resolve();

  let activeModel = model;
  let sessionPreview = "";
  const sessionRoot = workspace?.root ?? cwd;
  let agent: CreatedAgent;
  tools.push(
    makeTaskTool({
      parent: () => agent,
      resolveChildModel: async (provider, name) => resolveForActive(activeModel, provider, name),
      newSession: (prompt, specs, name, _provider, resolved) =>
        createSession(resolved ?? (name ? { ...activeModel, model: name } : activeModel), prompt, specs),
      basePrompt: system,
      types: loadAgentTypes(cwd),
    }),
  );

  agent = {
    session: createSession(activeModel, system, tools),
    tools,
    undo,
    policy: loadPolicy(path.join(cwd, "forge.policy.yaml")),
    usage: new UsageTracker(activeModel, budget > 0 ? budget : null),
    screen: io?.screen ?? terminal,
    who: { agentId: "forge", sessionId: crypto.randomUUID() },
    cwd,
    workspace,
    telemetry: new Telemetry(path.join(sessionRoot, ".forge")),
    interactive: io ? true : Boolean(process.stdin.isTTY),
    async switchModel(target: string) {
      const parsed = parseModelTarget(target);
      const next = await resolveForActive(activeModel, parsed.provider, parsed.model);
      assertCredentials(next);
      agent.screen.working(true);
      const compacted = agent.session.compact
        ? await agent.session.compact(undefined, "", agent.signal).finally(() => agent.screen.working(false))
        : (agent.screen.working(false), null);
      if (compacted) agent.usage.addReply(compacted.usage);
      const carry = compacted && !compacted.fallback ? compacted.carried : "";
      const nextSession = createSession(next, system, tools, carry);
      activeModel = next;
      agent.session = nextSession;
      agent.usage.switchModel(next, carry ? estimateTokens(carry) : 0);
      return { model: next, carried: Boolean(carry) };
    },
    save(preview?: string) {
      const state = agent.session.snapshot?.();
      if (!state) return;
      if (!sessionPreview && preview) sessionPreview = preview.trim().slice(0, 80);
      saveSession(sessionRoot, {
        version: 1,
        id: agent.who.sessionId,
        provider: activeModel.provider,
        model: activeModel.model,
        updatedAt: new Date().toISOString(),
        preview: sessionPreview || "(conversation)",
        usage: agent.usage.exportState(),
        state,
      });
    },
    async resume(idOrLatest = "latest") {
      const saved = loadSession(sessionRoot, idOrLatest);
      if (!saved) {
        throw new Error(
          idOrLatest === "latest"
            ? "No saved sessions found in this folder."
            : `No saved session matching "${idOrLatest}".`,
        );
      }
      let targetModel = activeModel;
      if (!process.env["FORGE_PROVIDER"] && !process.env["FORGE_MODEL"]) {
        try {
          const candidate = await resolveForActive(activeModel, saved.provider, saved.model);
          assertCredentials(candidate);
          targetModel = candidate;
        } catch {
          // Keep current activeModel if saved provider is unavailable; session restores as transcript carry-over.
        }
      }
      const nextSession = createSession(targetModel, system, tools, "", saved.state);
      activeModel = targetModel;
      agent.session = nextSession;
      agent.who.sessionId = saved.id;
      sessionPreview = saved.preview;
      agent.usage.switchModel(targetModel, saved.usage.contextUsed);
      agent.usage.restoreState(saved.usage);
      return saved;
    },
    close: toolSet.close,
    approve(label, reason, access) {
      const ask = approvals.then(async () => {
        const kind = approvalKind(access);
        if (alwaysAllowed.has(kind)) return true;
        const answer = io ? await io.ask(label, reason) : await confirm(`${label}?`, agent.signal);
        if (answer === "always") alwaysAllowed.add(kind);
        return answer !== "no";
      });
      approvals = ask.catch(() => {});
      return ask;
    },
    audit(record) {
      try {
        recordDecision(record);
      } catch {
        // The audit log must never stop the work.
      }
    },
  };
  return agent;
}

async function resolveForActive(base: ModelInfo, provider?: string, name?: string): Promise<ModelInfo> {
  const resolved = resolveChildModel(base, provider, name);
  if (!resolved.contextWindow && resolved.baseUrl && (resolved.provider === "ollama" || resolved.provider === "magnitude" || resolved.provider === "fcc")) {
    const detected = await detectContextWindow({ ...process.env, FORGE_PROVIDER: resolved.provider, FORGE_MODEL: resolved.model });
    if (detected) return { ...resolved, contextWindow: detected };
  }
  return resolved;
}

function assertCredentials(model: ModelInfo): void {
  if (model.keyEnv && !model.apiKey && model.keyEnv !== "FORGE_API_KEY") {
    throw new Error(`Set ${model.keyEnv} to use ${model.provider}:\n\n    export ${model.keyEnv}=...\n\n  Run "forge providers" to see every provider and the key it needs.`);
  }
}

function createSession(model: ModelInfo, system: string, specs: ToolSpec[], initialCarry = "", initialState?: SessionState): Session {
  assertCredentials(model);
  return model.provider === "anthropic"
    ? anthropicSession(model.model, system, specs, initialCarry, initialState)
    : openaiSession(model.model, system, specs, model.baseUrl, model.apiKey, initialCarry, initialState);
}

/** "Always" covers all file reads, all file writes, one exact command, or one network operation on one host. */
function approvalKind(access: Access): string {
  if (access.kind === "shell") return `shell:${access.command}`;
  if (access.kind === "network") return `network:${access.operation}:${access.target}`;
  if (access.kind === "mcp") return `mcp:${access.server}:${access.tool}`;
  return access.kind;
}

function systemPrompt(cwd: string): string {
  let prompt = SYSTEM_PROMPT;
  for (const name of INSTRUCTION_FILES) {
    const file = path.join(cwd, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8").slice(0, 20_000);
    prompt += `\n\nThe project's own instructions (${name}):\n\n${text}`;
    break;
  }
  const map = buildRepoMap(cwd, repoMapBudget());
  if (map.text) {
    prompt += `\n\nA map of the project: source files, most depended-on first, with the names each defines. Read a file before relying on it.\n\n${map.text}`;
  }
  return prompt;
}
