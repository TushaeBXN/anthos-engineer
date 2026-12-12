/**
 * Custom slash prompt commands loaded from:
 *   1. ~/.claude/commands/*.md
 *   2. ~/.forge/commands/*.md
 *   3. <project>/.claude/commands/*.md
 *   4. <project>/.forge/commands/*.md   (highest precedence among custom commands)
 *
 * Nested files become colon-namespaced commands (e.g. git/commit.md -> /git:commit).
 * Templates support `$ARGUMENTS` and positional `$1`, `$2`, ... placeholders.
 * Unlike shell-eval hooks, prompts are injected into the agent turn so every action
 * the model takes still passes through Forge's policy and sandbox.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface CustomCommand {
  name: string;
  description: string;
  usage?: string;
  template: string;
  source: string;
}

/** Parse one markdown command file with optional frontmatter (`description`, `argument-hint`, `usage`). */
export function parseCommandFile(text: string, name: string, source: string): CustomCommand | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  let description = "";
  let usage: string | undefined;
  let body = trimmed;

  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fm) {
    const fields = new Map<string, string>();
    for (const line of fm[1]!.split(/\r?\n/)) {
      const kv = line.match(/^\s*([A-Za-z-]+)\s*:\s*(.*?)\s*$/);
      if (kv) fields.set(kv[1]!.toLowerCase(), kv[2]!.replace(/^["']|["']$/g, ""));
    }
    description = fields.get("description") ?? "";
    const hint = fields.get("usage") ?? fields.get("argument-hint");
    if (hint) usage = hint.startsWith("/") ? hint : `/${name} ${hint}`;
    body = fm[2]!.trim();
  }

  if (!body) return null;
  if (!description) {
    const firstLine = body.split(/\r?\n/).find((l) => l.trim() !== "")?.replace(/^#+\s*/, "").trim() ?? "Custom command.";
    description = firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
  }

  return { name, description, ...(usage ? { usage } : {}), template: body, source };
}

/** Load custom commands from user home and project `.claude/commands` & `.forge/commands`. */
export function loadCustomCommands(cwd: string, home: string = os.homedir()): Map<string, CustomCommand> {
  const roots = [
    { dir: path.join(home, ".claude", "commands"), label: "~/.claude/commands" },
    { dir: path.join(home, ".forge", "commands"), label: "~/.forge/commands" },
    { dir: path.join(cwd, ".claude", "commands"), label: ".claude/commands" },
    { dir: path.join(cwd, ".forge", "commands"), label: ".forge/commands" },
  ];
  const commands = new Map<string, CustomCommand>();

  for (const { dir, label } of roots) {
    for (const rel of walkMarkdown(dir)) {
      const name = rel.slice(0, -3).split(path.sep).join(":");
      if (!/^[\w:-]+$/.test(name)) continue;
      const content = fs.readFileSync(path.join(dir, rel), "utf8");
      const parsed = parseCommandFile(content, name, `${label}/${rel.split(path.sep).join("/")}`);
      if (parsed) commands.set(name, parsed);
    }
  }
  return commands;
}

/** Expand `$ARGUMENTS` and positional `$1`..`$9` placeholders in a custom command template. */
export function expandCommandTemplate(template: string, rawArgs: string): string {
  const args = rawArgs.trim();
  const positional = splitArgs(args);
  let usedPlaceholder = false;

  let expanded = template.replace(/\$ARGUMENTS\b/g, () => {
    usedPlaceholder = true;
    return args;
  });

  expanded = expanded.replace(/\$([1-9][0-9]*)\b/g, (_m, n) => {
    usedPlaceholder = true;
    return positional[Number(n) - 1] ?? "";
  });

  if (!usedPlaceholder && args) {
    expanded = `${expanded}\n\nArguments: ${args}`;
  }
  return expanded.trim();
}

function walkMarkdown(root: string, prefix = ""): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(root, prefix), { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? path.join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) files.push(...walkMarkdown(root, rel));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(rel);
  }
  return files;
}

function splitArgs(input: string): string[] {
  if (!input) return [];
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ""; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}
