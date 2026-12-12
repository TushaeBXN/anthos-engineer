/** glob and grep — how the agent finds files and code. */
import type { Tool } from "../agent/types.js";
import { formatGrepMatch, hostWorkspace } from "../agent/workspace.js";

const IGNORE = ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/.forge/**"];
const MAX_FILES = 200;
const MAX_MATCHES = 100;
const MAX_FILE_BYTES = 1_000_000;

export const glob: Tool = {
  name: "glob",
  description: 'Find files by name pattern, for example "src/**/*.ts" or "**/package.json".',
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern, relative to the project root" },
    },
    required: ["pattern"],
  },
  access: () => ({ kind: "read", path: "." }),
  label: (input) => `Find ${input.pattern}`,
  async run(input, cwd, workspace = hostWorkspace(cwd)) {
    const files = (await workspace.glob(String(input.pattern), IGNORE)).sort();
    if (files.length === 0) return { output: "No files match." };
    const more = files.length > MAX_FILES ? `\n(${files.length - MAX_FILES} more not shown; narrow the pattern)` : "";
    return { output: files.slice(0, MAX_FILES).join("\n") + more };
  },
};

export const grep: Tool = {
  name: "grep",
  description:
    "Search file contents with a regular expression. Returns matching lines as path:line: text. " +
    'Limit the search with files, for example "src/**/*.ts".',
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regular expression (JavaScript syntax)" },
      files: { type: "string", description: 'Glob of files to search (default "**/*")' },
    },
    required: ["pattern"],
  },
  access: () => ({ kind: "read", path: "." }),
  label: (input) => `Search ${input.pattern}`,
  async run(input, cwd, workspace = hostWorkspace(cwd)) {
    const pattern = String(input.pattern);
    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch (err) {
      return { output: `Invalid regular expression: ${(err as Error).message}`, isError: true };
    }

    const fileGlob = input.files === undefined ? undefined : String(input.files);
    const fast = await workspace.grep?.(pattern, fileGlob, IGNORE, MAX_MATCHES, MAX_FILE_BYTES);
    if (fast) {
      if (fast.matches.length === 0) return { output: "No matches." };
      const suffix = fast.truncated ? `\n(stopped at ${MAX_MATCHES} matches; narrow the search)` : "";
      return { output: fast.matches.join("\n") + suffix };
    }

    const files = (await workspace.glob(fileGlob ?? "**/*", IGNORE)).sort();
    const matches: string[] = [];
    for (const file of files) {
      const size = await workspace.size(file);
      if (size === null || size > MAX_FILE_BYTES) continue;
      const text = await workspace.readFile(file).catch(() => "");
      if (text.includes("\0")) continue; // binary file
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (!regex.test(lines[i])) continue;
        matches.push(formatGrepMatch(file, i + 1, lines[i]));
        if (matches.length >= MAX_MATCHES) {
          return { output: matches.join("\n") + `\n(stopped at ${MAX_MATCHES} matches; narrow the search)` };
        }
      }
    }
    return { output: matches.length > 0 ? matches.join("\n") : "No matches." };
  },
};
