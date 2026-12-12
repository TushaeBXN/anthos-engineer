/**
 * Where the tools work. Every file the tools read or write, every search, and every command they
 * run goes through a Workspace, so where that happens can change without changing the tools.
 *
 * Today there is one: the host workspace, which is your project folder, with commands in the OS
 * sandbox (agent/sandbox.ts). Next (docs/roadmap.md, step 6) comes an isolated copy of the project,
 * whose changes reach your files only after you review them; later, a container.
 *
 * Paths may be relative to the workspace root or absolute, as the tools accept them now.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { glob } from "glob";
import { sandboxHint, sandboxStatus, sandboxed } from "./sandbox.js";

export interface ExecResult {
  stdout: string;
  stderr: string;
  /** Exit code; null when the command was killed (a timeout). 0 means it succeeded. */
  code: number | null;
  timedOut: boolean;
  /** What the OS sandbox set aside or refused, for the model; empty when nothing was. */
  setAside: string;
  /** A hint for the model when the output looks like the sandbox blocked something. */
  hint: string;
}

export interface ExecOptions {
  timeoutMs: number;
  maxBuffer?: number;
  /**
   * false only for Forge's own fixed commands that read state (git diff, git status). Anything
   * the model chose runs in the sandbox.
   */
  sandbox?: boolean;
}

export interface BackgroundProcess {
  running(): boolean;
  code(): number | null;
  /** Read buffered output since `offset` (character index). */
  output(offset?: number): {
    text: string;
    nextOffset: number;
    running: boolean;
    code: number | null;
    setAside: string;
    hint: string;
  };
  /** Wait up to `ms` for new output past `offset` or process exit. */
  waitFor(offset: number, ms: number): Promise<void>;
  /** Wait up to `ms` for the process to exit (resolves early on exit). */
  waitExit(ms: number): Promise<void>;
  /** Terminate the background process (and its process group on POSIX). */
  kill(): Promise<void>;
}

export interface Workspace {
  /** The folder the tools work in. */
  readonly root: string;
  /** Set when root is an isolated copy (agent/isolate.ts): the project it was copied from. */
  readonly isolatedFrom?: string;
  /** Absolute path for a path the model gave. */
  resolve(file: string): string;
  readFile(file: string): Promise<string>;
  /** Write a file, creating its folders. */
  writeFile(file: string, content: string): Promise<void>;
  /** Size in bytes, or null when there is no such file. */
  size(file: string): Promise<number | null>;
  exists(file: string): Promise<boolean>;
  /** Files matching a pattern, relative to the root. */
  glob(pattern: string, ignore: string[]): Promise<string[]>;
  /** Fast content search (e.g. ripgrep). Returns null when unavailable so callers fall back to glob+readFile. */
  grep?(pattern: string, files: string | undefined, ignore: string[], maxMatches: number, maxFileBytes: number): Promise<{ matches: string[]; truncated: boolean } | null>;
  /** Run a program in the root. Never rejects: a failure is in the result. */
  exec(file: string, args: string[], options: ExecOptions): Promise<ExecResult | { error: string }>;
  /** Start a long-running command in the background (e.g. a dev server or watcher). */
  spawnBackground?(file: string, args: string[], options?: { maxBuffer?: number }): Promise<BackgroundProcess | { error: string }>;
}

/** Format a single grep match consistently across ripgrep and JS fallback. */
export function formatGrepMatch(file: string, lineNumber: number, lineText: string): string {
  const cleanFile = file.replace(/^\.\//, "").split(path.sep).join("/");
  return `${cleanFile}:${lineNumber}: ${lineText.replace(/\r?\n$/, "").trim().slice(0, 200)}`;
}

/** Build ripgrep CLI arguments matching `glob` ignore and file-filter semantics. */
export function buildRgArgs(pattern: string, files: string | undefined, ignore: string[], maxMatches: number, maxFileBytes: number): string[] {
  const args = [
    "--json",
    "--sort", "path",
    "--max-filesize", String(maxFileBytes),
  ];
  for (const pat of ignore) args.push("--glob", `!${pat}`);
  if (files && files !== "**/*") {
    const anchored = files.includes("/") || files.startsWith("!") ? files : `/${files}`;
    args.push("--glob", anchored);
  }
  // Stop early per-file so one minified file can't flood stdout before we hit maxMatches.
  args.push("--max-count", String(maxMatches), "--", pattern, ".");
  return args;
}

/** Parse ripgrep `--json` lines into formatted `file:line: text` matches. */
export function parseRgJson(output: string, maxMatches: number): { matches: string[]; truncated: boolean } {
  const matches: string[] = [];
  for (const line of output.split("\n")) {
    if (!line) continue;
    let msg: { type?: string; data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } } };
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type !== "match") continue;
    const file = msg.data?.path?.text;
    const lineNum = msg.data?.line_number;
    const text = msg.data?.lines?.text ?? "";
    if (!file || typeof lineNum !== "number") continue;
    matches.push(formatGrepMatch(file, lineNum, text));
    if (matches.length >= maxMatches) return { matches, truncated: true };
  }
  return { matches, truncated: false };
}

/** Run ripgrep in `root`; returns null if `rg` is missing or cannot handle the pattern so JS grep takes over. */
export function runRipgrep(
  root: string,
  pattern: string,
  files: string | undefined,
  ignore: string[],
  maxMatches: number,
  maxFileBytes: number,
  rgBin = "rg",
): Promise<{ matches: string[]; truncated: boolean } | null> {
  return new Promise((done) => {
    const args = buildRgArgs(pattern, files, ignore, maxMatches, maxFileBytes);
    const child = spawn(rgBin, args, { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
    const matches: string[] = [];
    let buf = "";
    let settled = false;
    const finish = (result: { matches: string[]; truncated: boolean } | null) => {
      if (settled) return;
      settled = true;
      done(result);
    };

    const consume = (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const parsed = parseRgJson(line, maxMatches - matches.length);
        matches.push(...parsed.matches);
        if (matches.length >= maxMatches) {
          child.kill();
          finish({ matches: matches.slice(0, maxMatches), truncated: true });
          return;
        }
        nl = buf.indexOf("\n");
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", consume);
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (settled) return;
      if (buf.trim()) consume("\n");
      if (settled) return;
      // rg exits 0 on matches, 1 on no matches, 2 on regex/CLI errors (fall back to JS).
      if (code === 0 || code === 1) finish({ matches, truncated: false });
      else finish(null);
    });
  });
}

/** Your project folder, as Forge has always worked: files directly, commands in the OS sandbox. */
export function hostWorkspace(root: string): Workspace {
  const resolve = (file: string) => path.resolve(root, file);
  return {
    root,
    resolve,
    readFile: (file) => fs.readFile(resolve(file), "utf8"),
    async writeFile(file, content) {
      const abs = resolve(file);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, "utf8");
    },
    size: async (file) => (await fs.stat(resolve(file)).catch(() => null))?.size ?? null,
    exists: async (file) => (await fs.stat(resolve(file)).catch(() => null)) !== null,
    glob: (pattern, ignore) => glob(pattern, { cwd: root, ignore, nodir: true }),
    grep: (pattern, files, ignore, maxMatches, maxFileBytes) =>
      runRipgrep(root, pattern, files, ignore, maxMatches, maxFileBytes),
    exec(file, args, options) {
      const status = sandboxStatus();
      const launch = options.sandbox === false ? { file, args } : sandboxed(file, args, root, status);
      if ("error" in launch) return Promise.resolve({ error: launch.error });
      return new Promise((done) => {
        execFile(launch.file, launch.args, { cwd: root, timeout: options.timeoutMs, maxBuffer: options.maxBuffer ?? 10_000_000 }, (error, stdout, stderr) => {
          const setAside = ("after" in launch ? launch.after?.() : "") ?? "";
          const output = [stdout, stderr].filter(Boolean).join("\n");
          done({
            stdout: String(stdout),
            stderr: String(stderr),
            code: error ? (error.killed ? null : typeof error.code === "number" ? error.code : 1) : 0,
            timedOut: error?.killed === true,
            setAside,
            hint: error && options.sandbox !== false ? sandboxHint(output, status) : "",
          });
        });
      });
    },
    spawnBackground(file, args, options = {}) {
      const status = sandboxStatus();
      const launch = sandboxed(file, args, root, status);
      if ("error" in launch) return Promise.resolve({ error: launch.error });
      return Promise.resolve(
        createBackgroundProcess(
          launch.file,
          launch.args,
          root,
          options.maxBuffer ?? 200_000,
          "after" in launch ? launch.after : undefined,
          (text) => sandboxHint(text, status),
        ),
      );
    },
  };
}

/** Shared background process wrapper for hostWorkspace and containerSession. */
export function createBackgroundProcess(
  file: string,
  args: string[],
  cwd: string,
  maxBuffer = 200_000,
  after?: () => string,
  hintFor?: (output: string) => string,
): BackgroundProcess {
  const child = spawn(file, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let buffer = "";
  let totalWritten = 0;
  let exited = false;
  let exitCode: number | null = null;
  let setAside = "";
  let hint = "";
  const waiters = new Set<() => void>();
  const wake = () => {
    for (const fn of waiters) fn();
  };

  const append = (chunk: string) => {
    totalWritten += chunk.length;
    buffer += chunk;
    if (buffer.length > maxBuffer) buffer = buffer.slice(buffer.length - maxBuffer);
    wake();
  };

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);

  const terminate = (sig: NodeJS.Signals) => {
    if (exited || !child.pid) return;
    try {
      if (process.platform !== "win32") process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch {
      try { child.kill(sig); } catch { /* already gone */ }
    }
  };
  const onProcessExit = () => terminate("SIGKILL");
  process.once("exit", onProcessExit);

  const finish = (code: number | null) => {
    if (exited) return;
    exited = true;
    exitCode = code;
    process.removeListener("exit", onProcessExit);
    setAside = after?.() ?? "";
    if (code !== 0 && hintFor) hint = hintFor(buffer);
    wake();
  };

  child.on("error", (err) => {
    append(err.message + "\n");
    finish(1);
  });
  child.on("close", (code) => finish(code));

  const waitUntil = (pred: () => boolean, ms: number): Promise<void> => {
    if (exited || pred() || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        waiters.delete(check);
        resolve();
      };
      const check = () => {
        if (exited || pred()) done();
      };
      const timer = setTimeout(done, ms);
      waiters.add(check);
    });
  };

  return {
    running: () => !exited,
    code: () => exitCode,
    output(offset = 0) {
      const baseOffset = totalWritten - buffer.length;
      const start = Math.max(0, offset - baseOffset);
      return {
        text: buffer.slice(start),
        nextOffset: totalWritten,
        running: !exited,
        code: exitCode,
        setAside,
        hint,
      };
    },
    waitFor: (offset, ms) => waitUntil(() => totalWritten > offset, ms),
    waitExit: (ms) => waitUntil(() => exited, ms),
    kill() {
      if (exited) return Promise.resolve();
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(force);
          clearTimeout(giveUp);
          waiters.delete(onExit);
          resolve();
        };
        const onExit = () => {
          if (exited) done();
        };
        waiters.add(onExit);
        terminate("SIGTERM");
        const force = setTimeout(() => terminate("SIGKILL"), 1_000);
        const giveUp = setTimeout(done, 1_500);
      });
    },
  };
}
