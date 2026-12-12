/**
 * Before a `git push` runs, look for secrets in the commits it would send. Whatever model is
 * driving, a key in an unpushed commit stops the push: once it is on GitHub it has to be revoked,
 * and deleting the commit later doesn't take it back.
 *
 * Forge's own check for common key formats always runs; gitleaks runs too when it is installed (it
 * reads the project's .gitleaks.toml and .gitleaksignore). Each catches keys the other misses. Secret values are never shown:
 * only the kind of key, the file, the commit, and the first characters.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { extractRunnerCommand, parseGitSubcommand, splitChain, unwrapCommand } from "../policy/shell.js";

export interface SecretFinding {
  kind: string;
  file: string;
  commit: string;
  /** The first few characters, then ****. Never the whole value. */
  preview: string;
}

export interface PushScan {
  /** How many commits would be sent. */
  commits: number;
  /** "gitleaks + built-in" when gitleaks is installed: each catches keys the other misses. */
  scanner: "gitleaks + built-in" | "built-in";
  findings: SecretFinding[];
}

/** True when a shell command (or any command in a chain, wrapper, or subshell) is a git push. */
export function isGitPush(command: string, depth = 0): boolean {
  if (depth > 3) return false;
  return splitChain(command).some((part) => {
    const { rest, name } = unwrapCommand(part);
    if (rest.length === 0) return false;
    if (name === "git") return parseGitSubcommand(rest).sub === "push";
    const { isRunner, inner } = extractRunnerCommand(name, rest);
    return isRunner && inner ? isGitPush(inner, depth + 1) : false;
  });
}

/** Common key formats. Each is specific enough that a match is very likely a real key. */
const PATTERNS: { kind: string; regex: RegExp }[] = [
  { kind: "Anthropic API key", regex: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { kind: "OpenAI API key", regex: /sk-(?!ant-)(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/ },
  { kind: "GitHub token", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/ },
  { kind: "AWS access key", regex: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { kind: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "Slack token", regex: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { kind: "Hugging Face token", regex: /\bhf_[A-Za-z0-9]{34,}\b/ },
  { kind: "npm token", regex: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { kind: "Stripe live key", regex: /\b[sr]k_live_[A-Za-z0-9]{20,}/ },
  { kind: "Private key", regex: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ },
];

/** Keys whose values are secret whatever they look like: names ending in password, token, apiKey and so on. */
const SECRET_KEY = /(?:pass(?:word|phrase)?|secret|token|api[-_]?key|auth(?:orization)?|credentials?|cookie|private[-_]?key)$/i;
/** Long strings are shortened in the audit log; the hash still lets you match a value you have. */
const MAX_ARG_CHARS = 200;
const MAX_ARGS_CHARS = 4_000;

/**
 * A tool call's arguments for the audit log: JSON, with secrets masked and long values shortened.
 * A value is masked when its key names a secret, or when it contains a known key format.
 */
export function auditArgs(input: Record<string, unknown>): string {
  const mask = (key: string, value: unknown): unknown => {
    if (typeof value !== "string") return value;
    if (SECRET_KEY.test(key) && value !== "") return "[masked]";
    let text = value;
    for (const { regex } of PATTERNS) text = text.replace(new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : regex.flags + "g"), "[masked]");
    if (text.length <= MAX_ARG_CHARS) return text;
    const hash = crypto.createHash("sha256").update(value).digest("hex").slice(0, 12);
    return `${text.slice(0, MAX_ARG_CHARS)}… [${value.length} chars, sha256 ${hash}]`;
  };
  const json = JSON.stringify(input, (key, value) => mask(key, value)) ?? "{}";
  return json.length <= MAX_ARGS_CHARS ? json : `${json.slice(0, MAX_ARGS_CHARS)}… [truncated]`;
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
}

/**
 * The commits a push could send: those on any local branch that no remote has yet. All branches, not
 * just HEAD, since `git push origin other-branch` sends a branch you aren't on.
 */
function outgoing(cwd: string): string[] | null {
  try {
    git(["rev-parse", "--verify", "HEAD"], cwd);
  } catch {
    return null;
  }
  const out = git(["rev-list", "--branches", "--not", "--remotes"], cwd).trim();
  return out ? out.split("\n") : [];
}

function hasGitleaks(): boolean {
  try {
    execFileSync("gitleaks", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function preview(secret: string): string {
  return `${secret.slice(0, Math.min(4, Math.floor(secret.length / 4)))}****`;
}

function withGitleaks(cwd: string): SecretFinding[] {
  const logOpts = "--branches --not --remotes";
  let report: string;
  try {
    report = execFileSync(
      "gitleaks",
      ["git", "--log-opts", logOpts, "--redact", "--no-banner", "--exit-code", "0", "--report-format", "json", "--report-path", "-", "."],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 },
    );
  } catch {
    return [];
  }
  const found = JSON.parse(report || "[]") as { RuleID: string; File: string; Commit: string }[];
  return found.map((f) => ({ kind: f.RuleID, file: f.File, commit: f.Commit.slice(0, 7), preview: "(hidden by gitleaks)" }));
}

/** Forge's own check: lines the outgoing commits add, against PATTERNS. */
export function builtIn(cwd: string, commits: string[]): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const commit of commits) {
    const diff = git(["show", "--format=", "--unified=0", "--no-color", "--no-ext-diff", commit], cwd);
    let file = "";
    for (const line of diff.split("\n")) {
      if (line.startsWith("+++ ")) { file = line.replace(/^\+\+\+ (b\/)?/, ""); continue; }
      if (!line.startsWith("+")) continue;
      for (const { kind, regex } of PATTERNS) {
        const match = regex.exec(line);
        if (match) findings.push({ kind, file, commit: commit.slice(0, 7), preview: preview(match[0]) });
      }
    }
  }
  return findings;
}

/** Scan what a push from cwd would send. null when there is nothing to check (not a repository). */
export function scanPush(cwd: string): PushScan | null {
  let commits: string[] | null;
  try {
    commits = outgoing(cwd);
  } catch {
    return null;
  }
  if (commits === null) return null;
  if (commits.length === 0) return { commits: 0, scanner: "built-in", findings: [] };
  const ours = builtIn(cwd, commits);
  if (!hasGitleaks()) return { commits: commits.length, scanner: "built-in", findings: ours };
  // Both, without listing one secret twice (same commit and file).
  const seen = new Set(ours.map((f) => `${f.commit} ${f.file}`));
  const theirs = withGitleaks(cwd).filter((f) => !seen.has(`${f.commit} ${f.file}`));
  return { commits: commits.length, scanner: "gitleaks + built-in", findings: [...ours, ...theirs] };
}

/** One line per finding, safe to show and to send to the model. */
export function describeFindings(findings: SecretFinding[]): string {
  return findings.map((f) => `${f.kind} in ${f.file} (commit ${f.commit}): ${f.preview}`).join("\n");
}
