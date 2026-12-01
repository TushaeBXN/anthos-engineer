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
import { execFile } from "node:child_process";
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
  /** Run a program in the root. Never rejects: a failure is in the result. */
  exec(file: string, args: string[], options: ExecOptions): Promise<ExecResult | { error: string }>;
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
  };
}
