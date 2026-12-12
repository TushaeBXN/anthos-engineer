/**
 * Shared shell-chain splitting, wrapper unwrapping, and git subcommand parsing.
 * Used by both policy/check.ts and agent/pushcheck.ts so a command hidden behind
 * `env`, `sudo`, `VAR=val`, a full path (`/usr/bin/git`), or `sh -c` is judged
 * the same way by policy rules and the pre-push secret check.
 */
import path from "node:path";

/** Programs that run the rest of the line as a command: what runs is the command after them. */
export const WRAPPERS = new Set(["env", "command", "exec", "nohup", "nice", "time", "timeout", "stdbuf", "sudo", "doas", "caffeinate"]);
/** Shells: with -c they run a command given as text. */
export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "pwsh", "powershell", "cmd"]);
/** Programs that run commands this check can't follow (from input, or built from arguments). */
export const RUNNERS = new Set(["eval", "xargs", "source", ".", "watch", "parallel", "script"]);
/** find runs a command for each file with these. */
export const FIND_RUN = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** git's own options before the subcommand that take a value: git -C dir push, git -c key=value log. */
export const GIT_OPTION_VALUES = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
  "--super-prefix",
  "--attr-source",
]);

/** Split a shell command line on unquoted chain/pipe operators into individual command segments. */
export function splitChain(command: string): string[] {
  const parts: string[] = [];
  let quote: "'" | '"' | null = null;
  let start = 0;

  const push = (end: number) => {
    const part = command.slice(start, end).trim();
    if (part) parts.push(part);
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== "'") {
      if (ch === "\\") { i++; continue; }
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
      push(i);
      i++;
      start = i + 1;
    } else if (ch === ";" || ch === "|" || ch === "\n") {
      push(i);
      start = i + 1;
    }
  }
  push(command.length);
  return parts;
}

/** Split one command segment into words, keeping quoted strings intact. */
export function splitWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== "'" && ch === "\\" && i + 1 < command.length) {
      current += command[++i];
      inWord = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      inWord = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inWord) {
        words.push(current);
        current = "";
        inWord = false;
      }
      continue;
    }
    current += ch;
    inWord = true;
  }
  if (inWord) words.push(current);
  return words;
}

/** The program a word names, however it's written: /usr/bin/GIT, "git", git.exe → git. */
export function program(word: string | undefined): string {
  return path.basename((word ?? "").replace(/^["']+|["']+$/g, "")).toLowerCase().replace(/\.exe$/, "");
}

export const unquote = (text: string): string =>
  text.trim().replace(/^(["'])([\s\S]*)\1$/, "$2").replace(/^["']|["']$/g, "");

export interface UnwrappedCommand {
  words: string[];
  rest: string[];
  name: string;
  wrapped: boolean;
}

/** Strip leading VAR=value assignments and wrapper binaries (env, sudo, timeout, ...). */
export function unwrapCommand(command: string): UnwrappedCommand {
  const words = splitWords(command);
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
  const rest = words.slice(start);
  return { words, rest, name: program(rest[0]), wrapped: start > 0 };
}

/** Detect `sh -c "..."`, `eval ...`, `xargs ...`, or `find ... -exec ...` and extract the inner text when visible. */
export function extractRunnerCommand(name: string, rest: string[]): { isRunner: boolean; inner: string } {
  const c = SHELLS.has(name) ? rest.findIndex((w, i) => i > 0 && /^[-/][a-z]*c[a-z]*$/i.test(w)) : -1;
  if (c > 0) return { isRunner: true, inner: rest.slice(c + 1).join(" ") };
  if (RUNNERS.has(name)) return { isRunner: true, inner: rest.slice(1).join(" ") };
  const findIdx = rest.findIndex((w) => FIND_RUN.has(w));
  if (findIdx >= 0) {
    const tail = rest.slice(findIdx + 1);
    const endIdx = tail.findIndex((w) => w === ";" || w === "+");
    const innerWords = endIdx >= 0 ? tail.slice(0, endIdx) : tail;
    return { isRunner: true, inner: innerWords.join(" ") };
  }
  return { isRunner: false, inner: "" };
}

/** Given words starting with `git`, find its subcommand, trailing args, and whether global flags preceded it. */
export function parseGitSubcommand(words: string[]): { sub: string | undefined; rest: string[]; globals: boolean } {
  let i = 1;
  while (i < words.length && words[i]!.startsWith("-")) i += GIT_OPTION_VALUES.has(words[i]!) ? 2 : 1;
  return {
    sub: words[i],
    rest: words.slice(i + 1),
    globals: i > 1,
  };
}
