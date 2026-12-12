import type { Workspace } from "./workspace.js";
/**
 * The few shapes the whole agent shares. Providers translate these to and from
 * their own API formats, so the loop and the tools never see provider types.
 */
import type { Access } from "../policy/check.js";

/** The model asking for a tool to be run. */
export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** What we send back to the model after running (or refusing) a tool call. */
export interface ToolResult {
  id: string;
  output: string;
  isError: boolean;
}

/** Token counts for one model request. */
export interface Usage {
  /** Input tokens billed at the full rate. */
  inputTokens: number;
  /** Input tokens served from the provider's prompt cache (cheaper). */
  cachedTokens: number;
  outputTokens: number;
}

/** One reply from the model. */
export interface Reply {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
  /** done: finished · tools: wants tools run · cut_off: hit the output limit · refused: declined · aborted: cancelled */
  stopped: "done" | "tools" | "cut_off" | "refused" | "aborted";
}

/** Provider-format conversation snapshot for persisting and resuming sessions. */
export interface SessionState {
  providerFormat: "anthropic" | "openai";
  carry: string;
  messages: unknown[];
}

/** A conversation with one model. It keeps its own message history. */
export interface Session {
  /** onText, when given, receives the reply's text piece by piece as the model writes it. */
  send(input: string | ToolResult[], onText?: (delta: string) => void, signal?: AbortSignal): Promise<Reply>;
  /**
   * Replace the conversation so far with a summary the model writes, to free context. `pending` is
   * input not yet sent (tool results, or a message); it is folded into the summary. The next send()
   * starts from the summary. If summarizing fails, the history is cleared and `fallback` is true.
   * Returns null when there is nothing to compact.
   */
  compact?(pending: string | ToolResult[] | undefined, latestRequest: string, signal?: AbortSignal): Promise<Compaction | null>;
  /** Export the current conversation state for persistence (`--continue` / `/resume`). */
  snapshot?(): SessionState;
}

export interface Compaction {
  /** What the model wrote. */
  summary: string;
  /** All that replaces the conversation: the summary, the user's request and the latest results. */
  carried: string;
  usage: Usage;
  fallback: boolean;
}

/** What the model is told about a tool. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    /** JSON Schema per input. Forge's own tools use type and description; MCP tools may use anything. */
    properties: Record<string, { type?: string | string[]; description?: string; [key: string]: unknown }>;
    required: string[];
  };
}

export interface ToolOutput {
  output: string;
  isError?: boolean;
  /** Set by tools that change a file, so the status line can count lines. */
  lines?: { file: string; added: number; removed: number };
}

/** A tool the agent can run. */
export interface Tool extends ToolSpec {
  /** What this call touches, so the policy can be checked before it runs. */
  access(input: Record<string, unknown>, cwd?: string): Access;
  /** A short, human-readable line for the terminal, e.g. "Edit src/api.ts". */
  label(input: Record<string, unknown>): string;
  /**
   * workspace is where files and commands live (agent/workspace.ts). Tools that touch files or run
   * commands go through it; without one, they work on cwd directly, as on the host.
   */
  run(input: Record<string, unknown>, cwd: string, workspace?: Workspace, context?: ToolContext): Promise<ToolOutput>;
}

/** Who is calling a tool. Sub-agents have their own agentId ("forge/explore"). */
export interface ToolContext {
  agentId: string;
  sessionId?: string;
}
