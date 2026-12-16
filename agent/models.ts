/**
 * What Forge knows about each model: who can see its weights, where it runs,
 * how much it can hold, and what it costs. APIs do not report most of this,
 * so it is kept here by hand. Update these tables when models change.
 *
 * Config precedence (highest to lowest):
 *   FORGE_* env vars  →  ~/.forgerc  →  built-in defaults
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ModelInfo {
  provider: string;
  model: string;
  /** open: the weights are published · closed: only the vendor has them */
  weights: "open" | "closed" | "unknown";
  /** local: runs on this machine · hosted: your code is sent to a server */
  runs: "local" | "hosted";
  /** Tokens the model can hold in one conversation, when known. */
  contextWindow: number | null;
  /** US dollars per million tokens, when known. */
  price: { input: number; output: number } | null;
  /** Where OpenAI-compatible requests are sent (unused for Anthropic). */
  baseUrl: string | undefined;
  /** The environment variable holding this provider's key; null for local servers. */
  keyEnv: string | null;
  /** The key itself, read from keyEnv. Never from ~/.forgerc, which is plain text. */
  apiKey: string | undefined;
  /** True when the key is needed only sometimes (Magnitude: only from another computer). */
  keyOptional?: boolean;
}

interface ProviderInfo {
  weights: ModelInfo["weights"];
  runs: ModelInfo["runs"];
  /** Used when FORGE_MODEL is not set. Without one, FORGE_MODEL is required. */
  defaultModel?: string;
  baseUrl?: string;
  /** Each provider reads only its own key, so one provider's key is never sent to another. */
  keyEnv?: string;
  /** The key is needed only sometimes, e.g. for a local server reached from another computer. */
  keyOptional?: boolean;
  /** A server on this machine, even if it sends requests on (FCC): forge doctor lists its models and says how to start it. */
  onThisMachine?: boolean;
  /** Added to /models to list the model IDs a client should use (FCC: ?view=messages). */
  modelsQuery?: string;
  /** Shown by `forge providers`. */
  note?: string;
}

export const PROVIDERS: Record<string, ProviderInfo> = {
  anthropic: { weights: "closed", runs: "hosted", defaultModel: "claude-opus-5-5", keyEnv: "ANTHROPIC_API_KEY", note: "Claude" },
  openai: { weights: "closed", runs: "hosted", defaultModel: "gpt-4o", keyEnv: "OPENAI_API_KEY", note: "GPT models" },
  gemini: { weights: "closed", runs: "hosted", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", keyEnv: "GEMINI_API_KEY", note: "Google Gemini" },
  xai: { weights: "closed", runs: "hosted", baseUrl: "https://api.x.ai/v1", keyEnv: "XAI_API_KEY", note: "Grok" },
  mistral: { weights: "unknown", runs: "hosted", baseUrl: "https://api.mistral.ai/v1", keyEnv: "MISTRAL_API_KEY", note: "Mistral and Codestral" },
  deepseek: { weights: "open", runs: "hosted", defaultModel: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", keyEnv: "DEEPSEEK_API_KEY", note: "DeepSeek's own API" },
  openrouter: { weights: "unknown", runs: "hosted", baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY", note: "Hundreds of models, one key" },
  groq: { weights: "open", runs: "hosted", defaultModel: "llama-3.3-70b-versatile", baseUrl: "https://api.groq.com/openai/v1", keyEnv: "GROQ_API_KEY", note: "Fast open models" },
  together: { weights: "open", runs: "hosted", baseUrl: "https://api.together.xyz/v1", keyEnv: "TOGETHER_API_KEY", note: "Open models" },
  fireworks: { weights: "open", runs: "hosted", baseUrl: "https://api.fireworks.ai/inference/v1", keyEnv: "FIREWORKS_API_KEY", note: "Open models" },
  cerebras: { weights: "open", runs: "hosted", baseUrl: "https://api.cerebras.ai/v1", keyEnv: "CEREBRAS_API_KEY", note: "Fast open models" },
  anthos: { weights: "open", runs: "local", defaultModel: "anthos-v2:latest", baseUrl: "http://localhost:11434/v1", note: "Anthos 1 (v3.5f) via local Ollama, free" },
  ollama: { weights: "open", runs: "local", defaultModel: "llama3.1", baseUrl: "http://localhost:11434/v1", note: "Local, free" },
  lmstudio: { weights: "open", runs: "local", baseUrl: "http://localhost:1234/v1", note: "Local, free" },
  // Magnitude (magnitude.dev) spreads large open models across GPU, RAM and SSD. Its key is needed only
  // from another computer; model IDs come from its model list (forge doctor shows them).
  // Free Claude Code (github.com/alishahryar1/free-claude-code) runs on this machine but routes each request to
  // one of many providers, so code leaves the machine: "hosted". Its token is needed only with proxy auth on.
  fcc: { weights: "unknown", runs: "hosted", onThisMachine: true, baseUrl: "http://127.0.0.1:8082/v1", modelsQuery: "?view=messages", keyEnv: "FCC_API_KEY", keyOptional: true, note: "Free Claude Code: routes to many providers, some free" },
  magnitude: { weights: "open", runs: "local", onThisMachine: true, baseUrl: "http://127.0.0.1:10100/inference/v1", keyEnv: "MAGNITUDE_API_KEY", keyOptional: true, note: "Local, free; big open models on everyday hardware" },
};

/** Context window and price per million tokens. Anthropic figures as of 2026-11-03. */
const MODELS: Record<string, { contextWindow: number; price?: { input: number; output: number } }> = {
  "claude-fable-5-2": { contextWindow: 1_000_000, price: { input: 8, output: 40 } },
  "claude-opus-5-5": { contextWindow: 1_000_000, price: { input: 4, output: 20 } },
  "claude-opus-5": { contextWindow: 1_000_000, price: { input: 5, output: 25 } },
  "claude-sonnet-5-5": { contextWindow: 1_000_000, price: { input: 2, output: 10 } },
  "claude-sonnet-5": { contextWindow: 1_000_000, price: { input: 2, output: 10 } },
  "claude-haiku-5-5": { contextWindow: 1_000_000, price: { input: 0.1, output: 0.5 } },
  "claude-haiku-4-5": { contextWindow: 200_000, price: { input: 1, output: 5 } },
  // No price listed: set FORGE_PRICE_INPUT and FORGE_PRICE_OUTPUT to see cost.
  "gpt-4o": { contextWindow: 128_000 },
};

// ── Config file (~/.forgerc) ──────────────────────────────────────────────────

export interface ForgeRc {
  provider?: string;
  model?: string;
  baseUrl?: string;
  budget?: number;
  context?: number;
  priceInput?: number;
  priceOutput?: number;
  /** Token budget for the repo map in the system prompt. 0 turns it off. */
  repoMap?: number;
  /** Compact the conversation when it passes this share of the context window (0.7 = 70%). 0 turns it off. */
  compactAt?: number;
  /** Run shell commands in the OS sandbox: auto (when available), on (required), off. */
  sandbox?: string;
  /** Whether sandboxed commands may reach the internet ("on" or "off"); this machine is always reachable. */
  sandboxNetwork?: string;
  /** The image `forge --container` runs commands in. */
  containerImage?: string;
}

const RC_PATH = process.env["FORGE_RC"] ?? path.join(os.homedir(), ".forgerc");

function readRc(): ForgeRc {
  try {
    return JSON.parse(fs.readFileSync(RC_PATH, "utf8")) as ForgeRc;
  } catch {
    return {};
  }
}

export function writeRc(updates: Partial<ForgeRc>): void {
  const current = readRc();
  fs.writeFileSync(RC_PATH, JSON.stringify({ ...current, ...updates }, null, 2) + "\n", "utf8");
}

export { RC_PATH };

/**
 * Why ~/.forgerc can't be used, or null when it's fine or doesn't exist.
 * readRc() ignores a broken file so Forge still starts; `forge doctor` reports it.
 */
export function rcProblem(file: string = RC_PATH): string | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : (err as Error).message;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? null : "it isn't a JSON object";
  } catch (err) {
    return `it isn't valid JSON (${(err as Error).message})`;
  }
}

const detected = new Map<string, number>();

/**
 * Ask the server how big the model's context window really is, once, and remember it.
 * Magnitude lists it as context_length in its model list: the window it serves the model with.
 *
 * For Ollama:
 * Ollama loads a model with its num_ctx (set in the Modelfile), else OLLAMA_CONTEXT_LENGTH, else 4096,
 * not with the larger maximum the model supports, so that is what is used.
 * Returns the window, or null when it isn't Ollama or can't be reached. A set context always wins.
 */
export async function detectContextWindow(env: Record<string, string | undefined> = process.env): Promise<number | null> {
  let info: ModelInfo;
  try {
    info = resolveModel(env);
  } catch {
    return null;
  }
  if (info.contextWindow || !info.baseUrl) return info.contextWindow;
  if (info.provider === "magnitude" || info.provider === "fcc") return listedContext(info);
  if (info.provider !== "ollama" && info.provider !== "anthos") return info.contextWindow;
  try {
    const res = await fetch(`${info.baseUrl.replace(/\/v1\/?$/, "")}/api/show`, {
      method: "POST",
      body: JSON.stringify({ model: info.model }),
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return null;
    const shown = (await res.json()) as { parameters?: string };
    const numCtx = /(?:^|\n)\s*num_ctx\s+(\d+)/.exec(shown.parameters ?? "")?.[1];
    const window = Number(numCtx) || number(env["OLLAMA_CONTEXT_LENGTH"]) || 4096;
    detected.set(`${info.provider}:${info.model}`, window);
    return window;
  } catch {
    return null;
  }
}

/** The provider and address chosen, even when no model is chosen yet (same rules as resolveModel). */
export function chosenProvider(env: Record<string, string | undefined> = process.env): { provider: string; baseUrl: string | undefined } {
  const saved = readRc();
  const provider = (env["FORGE_PROVIDER"] ?? saved.provider ?? "anthropic").toLowerCase();
  const own = !saved.provider || saved.provider.toLowerCase() === provider;
  return { provider, baseUrl: env["FORGE_BASE_URL"] ?? (own ? saved.baseUrl : undefined) ?? PROVIDERS[provider]?.baseUrl };
}

/** The window a server's model list gives for this model: context_length (Magnitude, OpenRouter) or contextWindow (FCC). */
async function listedContext(info: ModelInfo): Promise<number | null> {
  try {
    const res = await fetch(`${info.baseUrl!.replace(/\/$/, "")}/models${PROVIDERS[info.provider]?.modelsQuery ?? ""}`, {
      headers: info.apiKey ? { authorization: `Bearer ${info.apiKey}` } : {},
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return null;
    const list = (await res.json()) as { data?: Array<{ id?: string; context_length?: number; contextWindow?: number; top_provider?: { context_length?: number } }> };
    const entry = list.data?.find((m) => m.id === info.model);
    const window = entry?.context_length || entry?.top_provider?.context_length || entry?.contextWindow;
    if (!window) return null;
    detected.set(`${info.provider}:${info.model}`, window);
    return window;
  } catch {
    return null;
  }
}

/** When to compact: FORGE_COMPACT_AT, then ~/.forgerc, then 0.7 (70% of the context window). */
export function compactAt(env: Record<string, string | undefined> = process.env): number {
  return number(env["FORGE_COMPACT_AT"]) ?? readRc().compactAt ?? 0.7;
}

/** Sandbox settings: FORGE_SANDBOX / FORGE_SANDBOX_NETWORK, then ~/.forgerc, then auto and on. */
export function sandboxSettings(env: Record<string, string | undefined> = process.env): { mode: string; network: boolean } {
  const rc = readRc();
  const mode = (env["FORGE_SANDBOX"] || rc.sandbox || "auto").toLowerCase();
  const network = (env["FORGE_SANDBOX_NETWORK"] || rc.sandboxNetwork || "on").toLowerCase();
  return { mode, network: network !== "off" && network !== "false" && network !== "0" };
}

/** The image for forge --container: FORGE_CONTAINER_IMAGE, then ~/.forgerc, then the official Node.js 22 image (it has git, Python and build tools). */
export function containerImage(env: Record<string, string | undefined> = process.env): string {
  return env["FORGE_CONTAINER_IMAGE"] || readRc().containerImage || DEFAULT_CONTAINER_IMAGE;
}

export const DEFAULT_CONTAINER_IMAGE = "node:22-bookworm";

/** How many tokens the repo map may use: FORGE_REPO_MAP, then ~/.forgerc, then 1024. */
export function repoMapBudget(env: Record<string, string | undefined> = process.env): number {
  return number(env["FORGE_REPO_MAP"]) ?? readRc().repoMap ?? 1024;
}

// ── Resolve ───────────────────────────────────────────────────────────────────

/** Work out which model to use, and what is known about it, from the environment. */
export function resolveModel(env: Record<string, string | undefined> = process.env, saved: ForgeRc = readRc()): ModelInfo {
  const provider = (env["FORGE_PROVIDER"] ?? saved.provider ?? "anthropic").toLowerCase();
  // ~/.forgerc's model, address, context and prices belong to its provider. When FORGE_PROVIDER
  // picks another one, they don't apply: asking Anthropic for an Ollama model only fails.
  const rc: ForgeRc = !saved.provider || saved.provider.toLowerCase() === provider
    ? saved
    : { ...saved, model: undefined, baseUrl: undefined, context: undefined, priceInput: undefined, priceOutput: undefined };
  const known = PROVIDERS[provider];
  const model = env["FORGE_MODEL"] ?? rc.model ?? known?.defaultModel;
  if (!model) throw new Error(`Choose a model for "${provider}": forge config set model <name>  (or set FORGE_MODEL). forge doctor lists the models a local server has.`);
  const listed = MODELS[model];

  const runs = known?.runs ?? "hosted";
  // Unknown providers (any OpenAI-compatible server) use FORGE_API_KEY.
  const keyEnv = known ? known.keyEnv ?? null : "FORGE_API_KEY";
  const priceIn = number(env["FORGE_PRICE_INPUT"]) ?? rc.priceInput ?? null;
  const priceOut = number(env["FORGE_PRICE_OUTPUT"]) ?? rc.priceOutput ?? null;
  const price =
    priceIn !== null && priceOut !== null ? { input: priceIn, output: priceOut }
    : runs === "local" ? { input: 0, output: 0 }
    : listed?.price ?? null;

  return {
    provider,
    model,
    weights: known?.weights ?? "unknown",
    runs,
    contextWindow: number(env["FORGE_CONTEXT"]) ?? rc.context ?? listed?.contextWindow ?? detected.get(`${provider}:${model}`) ?? null,
    price,
    baseUrl: env["FORGE_BASE_URL"] ?? rc.baseUrl ?? known?.baseUrl,
    keyEnv,
    apiKey: keyEnv ? env[keyEnv] || undefined : undefined,
    ...(known?.keyOptional ? { keyOptional: true } : {}),
  };
}

/**
 * Resolve a sub-agent's model, supporting overrides of model, provider, or both.
 * When switching providers, parent-specific FORGE_MODEL / FORGE_BASE_URL / FORGE_CONTEXT
 * env overrides are cleared so they don't leak onto the target provider.
 */
export function resolveChildModel(
  parent: ModelInfo,
  provider?: string,
  model?: string,
  env: Record<string, string | undefined> = process.env,
  saved: ForgeRc = readRc(),
): ModelInfo {
  const targetProvider = provider?.toLowerCase();
  if (!targetProvider || targetProvider === parent.provider) {
    if (!model || model === parent.model) return parent;
    const listed = MODELS[model];
    return {
      ...parent,
      model,
      contextWindow: listed?.contextWindow ?? detected.get(`${parent.provider}:${model}`) ?? parent.contextWindow,
      price: parent.runs === "local" ? { input: 0, output: 0 } : listed?.price ?? parent.price,
    };
  }
  const childEnv: Record<string, string | undefined> = {
    ...env,
    FORGE_PROVIDER: targetProvider,
    FORGE_MODEL: model,
    FORGE_BASE_URL: undefined,
    FORGE_CONTEXT: undefined,
    FORGE_PRICE_INPUT: undefined,
    FORGE_PRICE_OUTPUT: undefined,
  };
  return resolveModel(childEnv, saved);
}

/**
 * Parse a `/model` target string into optional provider and model:
 *   "claude-sonnet-5-5"          -> { model: "claude-sonnet-5-5" }
 *   "anthropic"                  -> { provider: "anthropic" }
 *   "anthropic/claude-haiku-4-5" -> { provider: "anthropic", model: "claude-haiku-4-5" }
 *   "openrouter/qwen/qwen3-coder"-> { provider: "openrouter", model: "qwen/qwen3-coder" }
 */
export function parseModelTarget(raw: string): { provider?: string; model?: string } {
  const input = raw.trim();
  const slash = input.indexOf("/");
  if (slash > 0) {
    const maybeProvider = input.slice(0, slash).toLowerCase();
    const rest = input.slice(slash + 1).trim();
    if (maybeProvider in PROVIDERS && rest) {
      return { provider: maybeProvider, model: rest };
    }
  }
  const lower = input.toLowerCase();
  if (lower in PROVIDERS) return { provider: lower };
  return { model: input };
}

function number(value: string | undefined): number | null {
  const n = Number(value);
  return value !== undefined && value !== "" && Number.isFinite(n) ? n : null;
}
