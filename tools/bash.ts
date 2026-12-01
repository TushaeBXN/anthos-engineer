/** bash — how the agent runs commands: tests, builds, git. */
import type { Tool } from "../agent/types.js";
import { hostWorkspace } from "../agent/workspace.js";

const TIMEOUT_MS = 120_000;

export const bash: Tool = {
  name: "bash",
  description:
    "Run a shell command in the project root and return its output and exit code. " +
    "Use it for tests, builds and git. Use read, glob and grep instead of cat, find and grep.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The command to run" },
    },
    required: ["command"],
  },
  access: (input) => ({ kind: "shell", command: String(input.command) }),
  label: (input) => `Run ${String(input.command).split("\n")[0].slice(0, 80)}`,
  async run(input, cwd, workspace = hostWorkspace(cwd)) {
    // Inside the OS sandbox when it's available (agent/sandbox.ts): writes only in the project and temp folders.
    const result = await workspace.exec("/bin/sh", ["-c", String(input.command)], { timeoutMs: TIMEOUT_MS });
    if ("error" in result) return { output: result.error, isError: true };
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    if (result.setAside) return { output: `${output}\n${result.setAside}`.trim(), isError: true };
    if (result.code === 0) return { output: output || "(no output)" };
    const why = result.timedOut ? `timed out after ${TIMEOUT_MS / 1000}s` : `exit code ${result.code ?? 1}`;
    return { output: `${output}\n(${why})${result.hint}`.trim(), isError: true };
  },
};
