/**
 * Session persistence: save conversation history and usage after each turn so
 * `forge --continue` and `/resume` pick up where you left off.
 *
 * Files live under `<cwd>/.forge/sessions/<id>.json`, with `<cwd>/.forge/sessions/latest`
 * pointing to the most recent session ID. `.forge/` is protected from agent edits and commands.
 */
import fs from "node:fs";
import path from "node:path";
import type { SessionState } from "./types.js";

export interface SavedUsage {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  contextUsed: number;
  contextFloor: number;
  billedUsd: number;
  hasPricedUsage: boolean;
}

export interface SavedSession {
  version: 1;
  id: string;
  provider: string;
  model: string;
  updatedAt: string;
  preview: string;
  usage: SavedUsage;
  state: SessionState;
}

export interface SessionSummary {
  id: string;
  provider: string;
  model: string;
  updatedAt: string;
  preview: string;
}

const MAX_TRANSCRIPT_CHARS = 12_000;

export function sessionsDir(cwd: string): string {
  return path.join(cwd, ".forge", "sessions");
}

function safeId(id: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(id);
}

/** Save a session snapshot and update the `latest` pointer. */
export function saveSession(cwd: string, session: SavedSession): void {
  if (!safeId(session.id)) throw new Error(`Invalid session id: ${session.id}`);
  if (session.state.messages.length === 0 && !session.state.carry) return;
  const dir = sessionsDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${session.id}.json`), JSON.stringify(session, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(dir, "latest"), session.id + "\n", "utf8");
}

/** Resolve `"latest"` or an ID / unique prefix to a saved session. */
export function loadSession(cwd: string, idOrLatest = "latest"): SavedSession | null {
  const dir = sessionsDir(cwd);
  if (!fs.existsSync(dir)) return null;

  let target = idOrLatest.trim() || "latest";
  if (target === "latest") {
    const latestFile = path.join(dir, "latest");
    if (fs.existsSync(latestFile)) {
      target = fs.readFileSync(latestFile, "utf8").trim();
    } else {
      const all = listSessions(cwd);
      if (all.length === 0) return null;
      target = all[0]!.id;
    }
  }

  const exact = safeId(target) ? path.join(dir, `${target}.json`) : "";
  if (exact && fs.existsSync(exact)) {
    return parseSaved(fs.readFileSync(exact, "utf8"));
  }

  // Allow short unique prefixes (e.g. first 8 chars of a UUID).
  const matches = listSessions(cwd).filter((s) => s.id.startsWith(target));
  if (matches.length === 1) {
    return parseSaved(fs.readFileSync(path.join(dir, `${matches[0]!.id}.json`), "utf8"));
  }
  return null;
}

/** List saved sessions, newest first. */
export function listSessions(cwd: string, limit = 20): SessionSummary[] {
  const dir = sessionsDir(cwd);
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  const list: SessionSummary[] = [];
  for (const file of entries) {
    try {
      const parsed = parseSaved(fs.readFileSync(path.join(dir, file), "utf8"));
      if (parsed) {
        list.push({
          id: parsed.id,
          provider: parsed.provider,
          model: parsed.model,
          updatedAt: parsed.updatedAt,
          preview: parsed.preview,
        });
      }
    } catch {
      // Skip unreadable or corrupt session files.
    }
  }
  list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return list.slice(0, limit);
}

function parseSaved(raw: string): SavedSession | null {
  const data = JSON.parse(raw) as Partial<SavedSession>;
  if (data.version !== 1 || typeof data.id !== "string" || !data.state || !Array.isArray(data.state.messages)) {
    return null;
  }
  return data as SavedSession;
}

/** Convert a saved SessionState into plain text carry-over when switching message formats across providers. */
export function stateToTranscript(state: SessionState): string {
  const lines: string[] = [];
  if (state.carry) lines.push(state.carry);

  for (const raw of state.messages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as { role?: unknown; content?: unknown };
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = extractText(msg.content).trim();
    if (!text) continue;
    lines.push(`${msg.role === "user" ? "User" : "Assistant"}: ${text}`);
  }
  if (lines.length === 0) return "";
  const joined = `[Resumed conversation from earlier session]\n${lines.join("\n\n")}`;
  return joined.length <= MAX_TRANSCRIPT_CHARS
    ? joined
    : `${joined.slice(0, MAX_TRANSCRIPT_CHARS)}\n(earlier transcript cut)`;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const b = block as { type?: unknown; text?: unknown };
      return b.type === "text" && typeof b.text === "string" ? b.text : "";
    })
    .filter(Boolean)
    .join("\n");
}
