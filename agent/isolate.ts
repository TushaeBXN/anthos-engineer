/**
 * `forge --isolated`: the tools work in a copy of the project, not the project itself.
 *
 * Forge copies the project (including .git) into a new folder under the system's temp folder and
 * points every tool there: reads, writes, edits, searches, commands and verify. Your project doesn't
 * change. The policy still checks every action, and commands still run in the OS sandbox, which now
 * confines them to the copy. Reviewing the copy's changes and applying them to the project is the
 * next step (docs/roadmap.md); until then, the copy is left in place when Forge exits.
 *
 * On macOS the copy is an APFS clone: instant, and it takes no extra space until files change. On
 * Linux it uses reflinks where the file system supports them (cp --reflink=auto), and a full copy
 * where it doesn't.
 *
 * Forge's file tools write only inside the copy, and a path into the project means the same file in
 * the copy. Commands are held to the copy by the sandbox, which also lets them write in the temp
 * folders: a project that is itself in a temp folder isn't protected from them.
 *
 * Not isolated: MCP servers (they run as you, outside the sandbox), and commands when the OS sandbox
 * isn't available (Windows, or Linux without bubblewrap).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostWorkspace, type Workspace } from "./workspace.js";
import { recordBaseline } from "./apply.js";

export interface IsolatedCopy {
  /** Your project. Nothing here changes during the session. */
  project: string;
  /** The copy the tools work in. */
  copy: string;
  /** The workspace for the copy. */
  workspace: Workspace;
  /** How the copy was made, for the screen. */
  method: "clone" | "copy";
}

/** Copy a project to a new folder and return a workspace there. */
export function isolatedCopy(project: string, platform: NodeJS.Platform = process.platform): IsolatedCopy {
  const real = fs.realpathSync(project);
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-isolated-")));
  const copy = path.join(parent, path.basename(real));
  recordBaseline(real, copy); // first, so a change made while copying shows as a conflict, not lost
  const method = copyTree(real, copy, platform);
  return { project: real, copy, workspace: copyWorkspace(real, copy), method };
}

/**
 * The host workspace at the copy, with two rules so Forge's own file tools stay in it too (commands
 * are held there by the sandbox): a path into the project means the same file in the copy, and
 * nothing is written outside the copy.
 */
function copyWorkspace(project: string, copy: string): Workspace {
  const host = hostWorkspace(copy);
  const inside = (abs: string, dir: string) => abs === dir || abs.startsWith(dir + path.sep);
  const resolve = (file: string) => {
    const abs = host.resolve(file);
    return inside(abs, project) ? path.join(copy, path.relative(project, abs)) : abs;
  };
  return {
    ...host,
    isolatedFrom: project,
    resolve,
    readFile: (file) => host.readFile(resolve(file)),
    size: (file) => host.size(resolve(file)),
    exists: (file) => host.exists(resolve(file)),
    async writeFile(file, content) {
      const abs = resolve(file);
      if (!inside(abs, copy)) throw new Error(`This is an isolated session: Forge writes only inside its copy of the project, not ${abs}.`);
      return host.writeFile(abs, content);
    },
  };
}

function copyTree(from: string, to: string, platform: NodeJS.Platform): IsolatedCopy["method"] {
  const run = (args: string[]) => execFileSync("cp", args, { stdio: "ignore" });
  if (platform === "darwin") {
    try {
      run(["-c", "-R", "-p", from, to]); // APFS clone
      return "clone";
    } catch {
      fs.rmSync(to, { recursive: true, force: true }); // not APFS: fall through
    }
  }
  if (platform === "linux") {
    try {
      run(["-a", "--reflink=auto", from, to]);
      return "copy";
    } catch {
      fs.rmSync(to, { recursive: true, force: true });
    }
  }
  fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  return "copy";
}
