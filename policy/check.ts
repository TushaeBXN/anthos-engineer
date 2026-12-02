/**
 * The one permission check. The agent loop calls check() before every tool
 * runs and gets back one of three answers:
 *
 *   allow — a policy rule permits it; run it.
 *   ask   — a rule requires approval, or no rule covers it; ask the person.
 *   deny  — a rule forbids it; never run it.
 *
 * Rules live in forge.policy.yaml and are matched by policy/evaluator.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluate } from "./evaluator.js";
import type { ActionRequest, ForgePolicy, PolicyDecisionRecord, Resource } from "./schema.js";

/** What a tool call touches. */
export type Access =
  | { kind: "read" | "write"; path: string }
  | { kind: "shell"; command: string }
  /** A request that leaves this machine. target is the host contacted. */
  | { kind: "network"; operation: string; target: string }
  /** A tool on an MCP server. readOnly is the server's own hint, used only to decide what may run in parallel. */
  | { kind: "mcp"; server: string; tool: string; readOnly: boolean }
  | { kind: "none" };

export interface Verdict {
  decision: "allow" | "ask" | "deny";
  reason: string;
  /** The rules that matched, for the audit log. */
  records: PolicyDecisionRecord[];
}

/** Turn the person's answer to an "ask" into a record for the audit log. */
export function humanDecision(access: Access, approved: boolean, who: Who, reason?: string): PolicyDecisionRecord {
  const request: ActionRequest =
    access.kind === "shell" ? { resource: "shell", operation: access.command, target: "*", ...who }
    : access.kind === "network" ? { resource: "network", operation: access.operation, target: access.target, ...who }
    : access.kind === "mcp" ? { resource: "mcp", operation: access.tool, target: access.server, ...who }
    : { resource: "filesystem", operation: access.kind, target: access.kind === "none" ? "" : access.path, ...who };
  return {
    request,
    decision: approved ? "allow" : "deny",
    matchedRuleId: null,
    reason: reason ?? (approved ? "Approved by the user" : "Declined by the user"),
    timestamp: new Date().toISOString(),
  };
}

export interface Who {
  agentId: string;
  sessionId: string;
}

/** Files the agent may never write: its own rules and its own records. */
const PROTECTED_WRITES = ["forge.policy.yaml", ".forge", ".git"];

/**
 * Whether a project path is one of PROTECTED_WRITES, however it is spelled. macOS and Windows
 * usually ignore case, so ".GIT/hooks/pre-commit" is the real hook there, and Windows also drops
 * trailing dots and spaces (".git." is ".git"). Comparing the plain form catches all of them;
 * on Linux it only also blocks files that differ from these names by case.
 */
function isProtected(target: string): boolean {
  const plain = target.split("/").map((part) => part.replace(/[. ]+$/, (tail) => (part === tail ? tail : "")).toLowerCase()).join("/");
  return PROTECTED_WRITES.some((p) => plain === p || plain.startsWith(p + "/"));
}

export function check(
  access: Access,
  policy: ForgePolicy,
  who: Who,
  cwd = process.cwd(),
): Verdict {
  if (access.kind === "none") {
    return { decision: "allow", reason: "No file or shell access", records: [] };
  }
  if (access.kind === "shell") return checkShell(access.command, policy, who);
  if (access.kind === "network") return verdict([ask("network", access.operation, access.target, policy, who)]);
  if (access.kind === "mcp") return verdict([ask("mcp", access.tool, access.server, policy, who)]);

  const target = policyPath(access.path, cwd);
  if (access.kind === "write" && isProtected(target)) {
    return { decision: "deny", reason: `Forge never writes to ${target}`, records: [] };
  }
  return verdict([ask("filesystem", access.kind, target, policy, who)]);
}

// ── Files ─────────────────────────────────────────────────────────────────────

/**
 * The path the policy sees: relative when the file is inside the project,
 * "." for the project folder itself, absolute when it is outside. Symlinks are
 * resolved first, so a link inside the project that points outside it is treated as outside.
 */
export function policyPath(filePath: string, cwd: string): string {
  const expanded = filePath.startsWith("~/") ? path.join(os.homedir(), filePath.slice(2)) : filePath;
  const absolute = realPath(path.resolve(cwd, expanded));
  const relative = path.relative(realPath(cwd), absolute);
  if (relative === "") return ".";
  const inside = !relative.startsWith("..") && !path.isAbsolute(relative);
  return inside ? relative.split(path.sep).join("/") : absolute;
}

/** Resolve symlinks for the part of the path that already exists. */
function realPath(absolute: string): string {
  let existing = absolute;
  const rest: string[] = [];
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  try {
    return path.join(fs.realpathSync(existing), ...rest);
  } catch {
    // Not allowed to look (a sandbox, or permissions): judge the path as written.
    return absolute;
  }
}

// ── Shell ─────────────────────────────────────────────────────────────────────

/** Things we cannot see through: substitution, variables, redirection, background jobs. */
const OPAQUE = /\$\(|\$[A-Za-z_{@*#?$!0-9-]|`|[<>]|(?<!&)&(?!&)/;

/** Programs that run the rest of the line as a command: what runs is the command after them. */
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "nice", "time", "timeout", "stdbuf", "sudo", "doas", "caffeinate"]);
/** Shells: with -c they run a command given as text. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "pwsh", "powershell", "cmd"]);
/** Programs that run commands this check can't follow (from input, or built from arguments). */
const RUNNERS = new Set(["eval", "xargs", "source", ".", "watch", "parallel", "script"]);
/** find runs a command for each file with these. */
const FIND_RUN = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** The program a word names, however it's written: /usr/bin/GIT, "git", git.exe → git. */
function program(word: string | undefined): string {
  return path.basename((word ?? "").replace(/^["']+|["']+$/g, "")).toLowerCase().replace(/\.exe$/, "");
}

const unquote = (text: string) => text.trim().replace(/^(["'])([\s\S]*)\1$/, "$2").replace(/^["']|["']$/g, "");

/** A rule that would allow this doesn't apply to it: ask instead. A deny stays a deny. */
function atMostAsk(v: Verdict, reason: string): Verdict {
  return v.decision === "allow" ? { decision: "ask", reason, records: v.records } : v;
}

function checkShell(command: string, policy: ForgePolicy, who: Who, depth = 0): Verdict {
  // Check each command in a chain on its own, so `x && git push origin main`
  // is still denied by the rule that denies `git push origin main`.
  const parts = command.split(/&&|\|\||[;|\n]/).map((p) => p.trim()).filter(Boolean);
  const verdicts = parts.map((part) => checkOneCommand(part, policy, who, depth));
  const records = verdicts.flatMap((v) => v.records);

  const denied = verdicts.find((v) => v.decision === "deny");
  if (denied) return { ...denied, records };
  if (OPAQUE.test(command)) {
    return { decision: "ask", reason: "Command uses redirection, substitution or variables", records };
  }
  const unsure = verdicts.find((v) => v.decision === "ask");
  if (unsure) return { ...unsure, records };
  return { decision: "allow", reason: verdicts[0]?.reason ?? "Empty command", records };
}

function checkOneCommand(command: string, policy: ForgePolicy, who: Who, depth: number): Verdict {
  const words = command.split(/\s+/).filter(Boolean);

  // Skip VAR=value and wrappers (env, nohup, sudo, timeout 5, nice -n 10 ...) to the command that runs.
  let start = 0;
  for (;;) {
    while (start < words.length && ASSIGNMENT.test(words[start]!)) start++;
    if (start < words.length && WRAPPERS.has(program(words[start]))) {
      start++;
      while (start < words.length && (words[start]!.startsWith("-") || /^\d+(\.\d+)?[smhd]?$/.test(words[start]!) || ASSIGNMENT.test(words[start]!))) start++;
      continue;
    }
    break;
  }
  const wrapped = start > 0;
  const rest = words.slice(start);
  const name = program(rest[0]);
  if (rest.length === 0) return verdict([ask("shell", command, "*", policy, who)]);

  if (name === "git") {
    const v = checkGit(rest, policy, who);
    return wrapped ? atMostAsk(v, "git run through another program or with variables set") : v;
  }

  // A shell given a command as text, eval, xargs, find -exec: check what can be seen for a deny,
  // but never allow on a rule, since what actually runs can differ from the text.
  const c = SHELLS.has(name) ? rest.findIndex((w, i) => i > 0 && /^[-/][a-z]*c[a-z]*$/i.test(w)) : -1;
  if (c > 0 || RUNNERS.has(name) || rest.some((w) => FIND_RUN.has(w))) {
    const inner = c > 0 ? unquote(rest.slice(c + 1).join(" ")) : RUNNERS.has(name) ? unquote(rest.slice(1).join(" ")) : "";
    const v = inner && depth < 3 ? checkShell(inner, policy, who, depth + 1) : { decision: "ask" as const, reason: "", records: [] };
    return v.decision === "deny" ? v : { decision: "ask", reason: `Runs another command (${name}), which the policy can't see into`, records: v.records };
  }

  // A rule for "npm test" also covers "npm test -- --watch": try the full
  // command, then drop one word at a time until a rule matches.
  for (let n = rest.length; n > 0; n--) {
    const record = ask("shell", rest.slice(0, n).join(" "), "*", policy, who);
    if (record.matchedRuleId) {
      const v = verdict([record]);
      return wrapped ? atMostAsk(v, "Command run through another program (env, sudo, nohup...) or with variables set") : v;
    }
  }
  return verdict([ask("shell", command, "*", policy, who)]);
}

/** git's own options before the subcommand that take a value: git -C dir push, git -c key=value log. */
const GIT_OPTION_VALUES = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix", "--attr-source"]);
/**
 * Options that make a git command that only looks do something else: write a file anywhere
 * (--output), read files outside the repository (--no-index), or run a program (--ext-diff,
 * --upload-pack, --receive-pack, --exec).
 */
const GIT_UNSAFE = /^--(?:output|no-index|ext-diff|textconv|upload-pack|receive-pack|exec)(?:=|$)/;

/** A ref as a rule names it: +main, HEAD:main, :main and refs/heads/main are all main. */
function refName(word: string): string {
  return word.replace(/^\+/, "").replace(/^.*:/, "").replace(/^refs\/heads\//, "");
}

function checkGit(words: string[], policy: ForgePolicy, who: Who): Verdict {
  let i = 1;
  while (i < words.length && words[i]!.startsWith("-")) i += GIT_OPTION_VALUES.has(words[i]!) ? 2 : 1;
  const globals = i > 1;
  const sub = words[i];
  if (sub === undefined) return verdict([ask("git", words.slice(1).join(" ") || "*", "*", policy, who)]);
  const rest = words.slice(i + 1);

  const forced = sub === "push" && rest.some((w) =>
    w.startsWith("--force") || w === "--mirror" || (/^-[^-]/.test(w) && w.includes("f")) || (!w.startsWith("-") && w.startsWith("+")));
  const operation = forced ? "force-push" : sub;
  const args = rest.filter((w) => !w.startsWith("-"));
  const targets = [...new Set(args.flatMap((w) => [w, refName(w)]).filter(Boolean))];
  // The whole command first, then each argument, so a rule that names a
  // branch ("main") matches wherever the branch appears.
  const records = ["*", ...targets].map((target) => ask("git", operation, target, policy, who));
  const denied = records.find((r) => r.decision === "deny" && r.matchedRuleId);
  if (denied) return { decision: "deny", reason: denied.reason, records: [denied] };
  const v = verdict([records[0]!]);
  if (globals) return atMostAsk(v, "git with options before the command (-C, -c, --git-dir...)");
  if (rest.some((w) => GIT_UNSAFE.test(w))) return atMostAsk(v, "git option that writes or reads files elsewhere, or runs a program");
  return v;
}

// ── Shared ────────────────────────────────────────────────────────────────────

function ask(
  resource: Resource,
  operation: string,
  target: string,
  policy: ForgePolicy,
  who: Who,
): PolicyDecisionRecord {
  return evaluate({ resource, operation, target, ...who }, policy);
}

function verdict(all: PolicyDecisionRecord[]): Verdict {
  const record = all[0];
  const records = all.filter((r) => r.matchedRuleId !== null);
  if (record.decision === "allow") return { decision: "allow", reason: record.reason, records };
  if (record.decision === "requires_approval") return { decision: "ask", reason: record.reason, records };
  // A rule said no: that is final. No rule at all: let the person decide.
  if (record.matchedRuleId) return { decision: "deny", reason: record.reason, records };
  return { decision: "ask", reason: "No policy rule covers this", records };
}
