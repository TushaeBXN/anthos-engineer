/** Every tool the agent has. To add one, write it and list it here. */
import type { UndoStack } from "../agent/undo.js";
import type { Tool } from "../agent/types.js";
import { makeBashTools } from "./bash.js";
import { makeFileTools } from "./files.js";
import { recall, remember } from "./memory.js";
import { findDependents, verify } from "./project.js";
import { glob, grep } from "./search.js";
import { webFetch, webSearch } from "./web.js";

export { read } from "./files.js";

/** Build the tool list and a cleanup hook for any session-scoped background tasks. */
export function makeToolSet(undo?: UndoStack): { tools: Tool[]; close: () => Promise<void> } {
  const { read, write, edit } = makeFileTools(undo);
  const { bash, bashOutput, bashKill, close } = makeBashTools();
  return {
    tools: [read, write, edit, glob, grep, bash, bashOutput, bashKill, findDependents, verify, webSearch, webFetch, recall, remember],
    close,
  };
}

/** Build the tool list. Pass an undo stack to enable /undo in the CLI. */
export function makeTools(undo?: UndoStack): Tool[] {
  return makeToolSet(undo).tools;
}

/** Default tool list without undo (tests, demo). */
export const tools: Tool[] = makeTools();
