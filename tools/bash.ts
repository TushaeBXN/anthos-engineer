/** bash, bash_output, and bash_kill — how the agent runs foreground and background commands. */
import type { Tool } from "../agent/types.js";
import { hostWorkspace, type BackgroundProcess } from "../agent/workspace.js";

const TIMEOUT_MS = 120_000;
const STARTUP_WAIT_MS = 500;
const MAX_WAIT_MS = 10_000;

interface TaskEntry {
  command: string;
  proc: BackgroundProcess;
  offset: number;
}

/** Create session-scoped bash + background task tools and a cleanup hook. */
export function makeBashTools(): {
  bash: Tool;
  bashOutput: Tool;
  bashKill: Tool;
  close: () => Promise<void>;
} {
  const tasks = new Map<string, TaskEntry>();
  let nextId = 1;

  const bash: Tool = {
    name: "bash",
    description:
      "Run a shell command in the project root and return its output and exit code. " +
      "Use it for tests, builds and git. Set background: true for long-running processes like dev servers or watchers, " +
      "then inspect them with bash_output and stop them with bash_kill. Use read, glob and grep instead of cat, find and grep.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command to run" },
        background: { type: "boolean", description: "Run in the background and return a task id (default false)" },
      },
      required: ["command"],
    },
    access: (input) => ({ kind: "shell", command: String(input.command) }),
    label: (input) => `${input.background ? "Start" : "Run"} ${String(input.command).split("\n")[0].slice(0, 80)}`,
    async run(input, cwd, workspace = hostWorkspace(cwd)) {
      const command = String(input.command);
      if (input.background === true) {
        if (!workspace.spawnBackground) {
          return { output: "Background processes are not supported in this workspace.", isError: true };
        }
        const started = await workspace.spawnBackground("/bin/sh", ["-c", command], { maxBuffer: 200_000 });
        if ("error" in started) return { output: started.error, isError: true };

        await started.waitExit(STARTUP_WAIT_MS);
        const initial = started.output(0);
        const text = initial.text.trim();
        if (initial.setAside) return { output: `${text}\n${initial.setAside}`.trim(), isError: true };
        if (!initial.running) {
          if (initial.code === 0) return { output: text || "(exited with code 0)" };
          return { output: `${text}\n(exit code ${initial.code ?? 1})${initial.hint}`.trim(), isError: true };
        }

        const id = `bg-${nextId++}`;
        tasks.set(id, { command, proc: started, offset: initial.nextOffset });
        const preview = text ? `\nInitial output:\n${text}` : "";
        return {
          output: `Started background task ${id}: ${command}${preview}\nUse bash_output with id "${id}" to read output, or bash_kill to stop it.`,
        };
      }

      // Inside the OS sandbox when it's available (agent/sandbox.ts): writes only in the project and temp folders.
      const result = await workspace.exec("/bin/sh", ["-c", command], { timeoutMs: TIMEOUT_MS });
      if ("error" in result) return { output: result.error, isError: true };
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
      if (result.setAside) return { output: `${output}\n${result.setAside}`.trim(), isError: true };
      if (result.code === 0) return { output: output || "(no output)" };
      const why = result.timedOut ? `timed out after ${TIMEOUT_MS / 1000}s` : `exit code ${result.code ?? 1}`;
      return { output: `${output}\n(${why})${result.hint}`.trim(), isError: true };
    },
  };

  const bashOutput: Tool = {
    name: "bash_output",
    description: "Read new output and status from a background bash task started with background: true.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task id returned by bash (e.g. bg-1)" },
        wait_ms: { type: "number", description: `Optional milliseconds to wait for new output or exit (up to ${MAX_WAIT_MS})` },
      },
      required: ["id"],
    },
    access: () => ({ kind: "none" }),
    label: (input) => `Output ${input.id}`,
    async run(input) {
      const id = String(input.id);
      const entry = tasks.get(id);
      if (!entry) return { output: `No background task named "${id}".`, isError: true };
      const waitMs = Math.min(MAX_WAIT_MS, Math.max(0, Number(input.wait_ms ?? 0)));
      if (waitMs > 0) await entry.proc.waitFor(entry.offset, waitMs);

      const out = entry.proc.output(entry.offset);
      entry.offset = out.nextOffset;
      const status = out.running ? "running" : `exited (code ${out.code ?? 1})`;
      const body = out.text.trim() || "(no new output)";
      const extra = [out.setAside, out.hint].filter(Boolean).join("\n");
      return {
        output: `[${id}] ${status}\n${body}${extra ? `\n${extra}` : ""}`.trim(),
        isError: Boolean(out.setAside) || (!out.running && out.code !== 0),
      };
    },
  };

  const bashKill: Tool = {
    name: "bash_kill",
    description: "Stop a running background bash task and return any remaining output.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task id returned by bash (e.g. bg-1)" },
      },
      required: ["id"],
    },
    access: () => ({ kind: "none" }),
    label: (input) => `Stop ${input.id}`,
    async run(input) {
      const id = String(input.id);
      const entry = tasks.get(id);
      if (!entry) return { output: `No background task named "${id}".`, isError: true };
      await entry.proc.kill();
      const out = entry.proc.output(entry.offset);
      tasks.delete(id);
      const body = out.text.trim();
      return { output: `Stopped ${id}.${body ? `\n${body}` : ""}` };
    },
  };

  const close = async () => {
    await Promise.all([...tasks.values()].map((t) => t.proc.kill()));
    tasks.clear();
  };

  return { bash, bashOutput, bashKill, close };
}

/** Default tools for tests and standalone callers. */
export const { bash, bashOutput, bashKill } = makeBashTools();
