/** read, write and edit — how the agent sees and changes files. */
import crypto from "node:crypto";
import path from "node:path";
import type { UndoStack } from "../agent/undo.js";
import type { Tool, ToolContext } from "../agent/types.js";
import { hostWorkspace } from "../agent/workspace.js";

const MAX_READ_LINES = 2000;

/**
 * One change at a time per file. Sub-agents run in parallel and share the files: without this, two
 * edits to one file can both read it, and the second write drops the first edit. Different files
 * still change in parallel.
 */
const fileLocks = new Map<string, Promise<unknown>>();

export function withFileLock<T>(file: string, change: () => Promise<T>): Promise<T> {
  const previous = fileLocks.get(file) ?? Promise.resolve();
  const next = previous.then(change, change);
  const settled = next.catch(() => {});
  fileLocks.set(file, settled);
  void settled.then(() => {
    if (fileLocks.get(file) === settled) fileLocks.delete(file);
  });
  return next;
}

/**
 * What each agent last saw of each file (a hash), from its own read, write or edit. A whole-file write
 * from an agent whose copy is out of date would drop changes made since by someone else (another
 * sub-agent, a command, the person), so it is refused until the agent reads the file again. edit
 * doesn't need this: it matches old_string against the file as it is now.
 */
const defaultSeen = new Map<string, string>();
const seenKey = (context: ToolContext, file: string) => `${context.sessionId ?? ""}\0${context.agentId}\0${file}`;
const digest = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

function noteSeen(seen: Map<string, string>, context: ToolContext | undefined, file: string, text: string): void {
  if (context) seen.set(seenKey(context, file), digest(text));
}

/** Why this write would drop someone else's change, or null when it's safe. */
function staleWrite(seen: Map<string, string>, context: ToolContext | undefined, file: string, current: string | null): string | null {
  if (!context || current === null) return null;
  const last = seen.get(seenKey(context, file));
  return last !== undefined && last !== digest(current) ? last : null;
}

function makeReadTool(seen: Map<string, string>): Tool {
  return {
    name: "read",
    description:
      "Read a text file. Each line is shown as its number, a →, then the line exactly as it is in the file; " +
      "the number and → are not part of the file, so leave them out of edit's old_string. Read a file before you edit it. " +
      "For long files pass offset (first line, from 1) and limit (number of lines).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, relative to the project root" },
        offset: { type: "number", description: "First line to return, starting at 1" },
        limit: { type: "number", description: `Number of lines to return (at most ${MAX_READ_LINES})` },
      },
      required: ["path"],
    },
    access: (input) => ({ kind: "read", path: String(input.path) }),
    label: (input) => `Read ${input.path}`,
    async run(input, cwd, workspace = hostWorkspace(cwd), context) {
      const text = await workspace.readFile(String(input.path));
      noteSeen(seen, context, workspace.resolve(String(input.path)), text);
      const all = text.split("\n");
      const start = Math.max(1, Number(input.offset ?? 1));
      const count = Math.min(MAX_READ_LINES, Number(input.limit ?? MAX_READ_LINES));
      const shown = all.slice(start - 1, start - 1 + count);
      const body = shown.map((line, i) => `${String(start + i).padStart(5)}→${line}`).join("\n");
      const end = start - 1 + shown.length;
      const more = end < all.length ? `\n(lines ${end + 1}–${all.length} not shown; pass offset to read them)` : "";
      return { output: body + more };
    },
  };
}

/** Call this to get write/edit tools wired up to an undo stack (and optional per-session seen map). */
export function makeWriteTools(undo?: UndoStack, seen: Map<string, string> = defaultSeen): { write: Tool; edit: Tool } {
  const write: Tool = {
    name: "write",
    description:
      "Create a file, or replace a whole file, with the given content. " +
      "To change part of an existing file, use edit instead.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, relative to the project root" },
        content: { type: "string", description: "The complete file content" },
      },
      required: ["path", "content"],
    },
    access: (input) => ({ kind: "write", path: String(input.path) }),
    label: (input) => `Write ${input.path}`,
    async run(input, cwd, workspace = hostWorkspace(cwd), context) {
      const file = workspace.resolve(String(input.path));
      const content = String(input.content);
      return withFileLock(file, async () => {
        const before = await workspace.readFile(file).catch(() => null);
        if (staleWrite(seen, context, file, before)) {
          return {
            output: `${input.path} has changed since you last read it (another agent, a command or the user changed it). ` +
              "Writing the whole file now would undo that change. Read it again, then use edit for your change, or write the full new content.",
            isError: true,
          };
        }
        undo?.push({ path: String(input.path), abs: file, before, at: new Date() });
        await workspace.writeFile(file, content);
        noteSeen(seen, context, file, content);
        return {
          output: `${before === null ? "Created" : "Replaced"} ${input.path}`,
          lines: { file: String(input.path), ...countChangedLines(before ?? "", content) },
        };
      });
    },
  };

  const edit: Tool = {
    name: "edit",
    description:
      "Replace an exact piece of text in a file. old_string must match the file exactly, " +
      "including indentation, and must appear only once unless replace_all is true.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, relative to the project root" },
        old_string: { type: "string", description: "The exact text to replace" },
        new_string: { type: "string", description: "The text to put in its place" },
        replace_all: { type: "boolean", description: "Replace every occurrence (default false)" },
      },
      required: ["path", "old_string", "new_string"],
    },
    access: (input) => ({ kind: "write", path: String(input.path) }),
    label: (input) => `Edit ${input.path}`,
    async run(input, cwd, workspace = hostWorkspace(cwd), context) {
      const file = workspace.resolve(String(input.path));
      let oldText = String(input.old_string);
      let newText = String(input.new_string);
      return withFileLock(file, async () => {
        const before = await workspace.readFile(file);

        // Windows line endings: models write "\n", the file has "\r\n". Match those lines as "\r\n",
        // and write the new text with "\r\n" too, so the file keeps one kind of line ending.
        if (oldText.includes("\n") && !oldText.includes("\r") && !before.includes(oldText) && before.includes("\r\n")) {
          oldText = oldText.replace(/\n/g, "\r\n");
          newText = newText.replace(/\r?\n/g, "\r\n");
        }

        const found = before.split(oldText).length - 1;
        if (oldText === "" || found === 0) {
          return { output: `old_string was not found in ${input.path}. ${nearMiss(before, oldText)}`, isError: true };
        }
        if (found > 1 && input.replace_all !== true) {
          return {
            output: `old_string appears ${found} times in ${input.path}. Add surrounding lines to make it unique, or set replace_all.`,
            isError: true,
          };
        }

        // split/join rather than replace(): "$" in new_string must stay literal.
        const after = input.replace_all === true
          ? before.split(oldText).join(newText)
          : before.replace(oldText, () => newText);
        // Only a change that happens gets an undo step.
        undo?.push({ path: String(input.path), abs: file, before, at: new Date() });
        await workspace.writeFile(file, after);
        noteSeen(seen, context, file, after);
        return {
          output: `Edited ${input.path} (${found} replacement${found === 1 ? "" : "s"})`,
          lines: { file: String(input.path), ...countChangedLines(before, after) },
        };
      });
    },
  };

  return { write, edit };
}

/** Build read/write/edit tools with their own isolated per-session seen-file map. */
export function makeFileTools(undo?: UndoStack): { read: Tool; write: Tool; edit: Tool } {
  const seen = new Map<string, string>();
  return { read: makeReadTool(seen), ...makeWriteTools(undo, seen) };
}

/** Default tools without an undo stack (used by tests and the demo). */
export const read: Tool = makeReadTool(defaultSeen);
export const { write, edit } = makeWriteTools(undefined, defaultSeen);

/**
 * Lines added and removed between two versions of a file. Each line of the old
 * version is paired with an identical line of the new one; what is left over
 * on either side was removed or added. A changed line counts as one of each.
 */
export function countChangedLines(before: string, after: string): { added: number; removed: number } {
  const lines = (text: string) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));
  const remaining = new Map<string, number>();
  for (const line of lines(before)) remaining.set(line, (remaining.get(line) ?? 0) + 1);

  let added = 0;
  for (const line of lines(after)) {
    const left = remaining.get(line) ?? 0;
    if (left > 0) remaining.set(line, left - 1);
    else added++;
  }
  let removed = 0;
  for (const left of remaining.values()) removed += left;
  return { added, removed };
}

/**
 * Why an edit's old_string didn't match, as far as can be told: line numbers copied from read,
 * or the same line with different spacing. Small models often get indentation wrong.
 */
export function nearMiss(file: string, oldText: string): string {
  if (/^\s*\d+(→|\t| {2})/m.test(oldText)) {
    return "It looks like it includes line numbers from read; leave out the number and →, and copy only the text after them.";
  }
  const first = oldText.split("\n").map((l) => l.trim()).find((l) => l !== "");
  if (first) {
    const lines = file.split("\n");
    const hits = lines.flatMap((line, i) => (line.trim() === first ? [i] : [])).slice(0, 3);
    if (hits.length > 0) {
      const shown = hits.map((i) => `line ${i + 1} is ${JSON.stringify(lines[i])}`).join("; ");
      return `A line with the same text but different spacing exists: ${shown}. Copy it exactly, with its leading spaces or tabs.`;
    }
  }
  return "Read the file and copy the text exactly, including spaces at the start of each line.";
}
