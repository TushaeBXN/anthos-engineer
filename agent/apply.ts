/**
 * Bringing an isolated session's changes back to the project (forge --isolated, forge --container).
 *
 * When the copy is made, Forge records the size and modification time of every project file in a
 * baseline next to the copy. At the end it compares the copy with that baseline to find what the
 * session added, changed and deleted, and the project with it to find conflicts: files that changed
 * in the project too, since the copy was made. Nothing is applied without the person choosing it,
 * and a conflicting file is never overwritten.
 *
 * Left out, both ways: .git (commits made in the copy stay there), node_modules, .forge and
 * forge.policy.yaml (a session can't change its own rules by way of apply). Symlinks aren't applied,
 * and nothing is written through a symlink in the project to a place outside it.
 *
 * The baseline, which says which project the copy belongs to, is kept in Forge's own folder
 * (~/.forge/isolated), not next to the copy: commands in the session may write in the temp folder
 * the copy is in, and a baseline they rewrote could point apply at another folder, such as home.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Forge's per-user folder, as in agent/mcp.ts (FORGE_HOME overrides, for tests). */
const forgeHome = () => process.env["FORGE_HOME"] ?? path.join(os.homedir(), ".forge");

/** Compared ignoring case: on macOS and Windows ".GIT" is .git. */
const SKIP = new Set([".git", "node_modules", ".forge", "forge.policy.yaml"]);

/** Where a copy's baseline is kept, out of the session's reach. */
function baselineFile(copy: string): string {
  const id = crypto.createHash("sha256").update(path.resolve(copy)).digest("hex").slice(0, 24);
  return path.join(forgeHome(), "isolated", `${id}.json`);
}

interface Baseline {
  project: string;
  /** When the baseline was recorded (ms). */
  at: number;
  /** Relative path → [size, mtimeMs] when the copy was made. */
  files: Record<string, [number, number]>;
}

export interface Change {
  path: string;
  kind: "added" | "modified" | "deleted";
  /** The project's file changed too since the copy was made: applying would lose that change. */
  conflict: boolean;
  binary: boolean;
}

/** Every regular file under dir, relative, outside SKIP. */
function walk(dir: string, rel = ""): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP.has(entry.name.toLowerCase())) continue;
    const child = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) out.push(...walk(dir, child));
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

const stamp = (file: string): [number, number] | null => {
  try {
    const s = fs.lstatSync(file);
    return s.isFile() ? [s.size, s.mtimeMs] : null;
  } catch {
    return null;
  }
};

/** Record the project's files. Call just before copying it; the baseline goes next to the copy. */
export function recordBaseline(project: string, copy: string): void {
  const files: Baseline["files"] = {};
  for (const rel of walk(project)) {
    const s = stamp(path.join(project, rel));
    if (s) files[rel] = s;
  }
  const baseline: Baseline = { project, at: Date.now(), files };
  const file = baselineFile(copy);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(baseline), { encoding: "utf8", mode: 0o600 });
}

function readBaseline(copy: string): Baseline {
  try {
    return JSON.parse(fs.readFileSync(baselineFile(copy), "utf8")) as Baseline;
  } catch {
    throw new Error(`${copy} isn't a copy Forge made for an isolated session (Forge has no record of it in ${path.dirname(baselineFile(copy))}).`);
  }
}

/** Whether target, with any symlinks in the folders above it resolved, is inside project. */
function landsInside(project: string, target: string): boolean {
  let dir = path.dirname(target);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const root = fs.realpathSync(project);
  const real = fs.realpathSync(dir);
  if (real !== root && !real.startsWith(root + path.sep)) return false;
  // The file itself must not be a symlink either: copying onto one writes where it points.
  try {
    return !fs.lstatSync(target).isSymbolicLink();
  } catch {
    return true; // doesn't exist yet
  }
}

/** The project a copy was made from. */
export function projectOf(copy: string): string {
  return readBaseline(copy).project;
}

const same = (a: string, b: string) => {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
};

const isBinary = (file: string) => {
  try {
    return fs.readFileSync(file).subarray(0, 8000).includes(0);
  } catch {
    return false;
  }
};

/** What the session changed in the copy, compared with the project as it was when the copy was made. */
export function findChanges(copy: string): Change[] {
  const { project, files, at } = readBaseline(copy);
  const changes: Change[] = [];
  const changedInProject = (rel: string) => {
    const now = stamp(path.join(project, rel));
    const then = files[rel];
    if (!then) return now !== null; // the project has a new file here
    return now === null || now[0] !== then[0] || now[1] !== then[1];
  };

  for (const rel of walk(copy)) {
    const inCopy = path.join(copy, rel);
    const inProject = path.join(project, rel);
    if (!(rel in files)) {
      // A file the session made. A conflict if the project now has one there too, unless it's identical.
      if (fs.existsSync(inProject) && same(inCopy, inProject)) continue;
      changes.push({ path: rel, kind: "added", conflict: fs.existsSync(inProject), binary: isBinary(inCopy) });
      continue;
    }
    const s = stamp(inCopy)!;
    const [size, mtime] = files[rel]!;
    // Same size and time: not touched, unless the file was new enough that an edit could share its
    // timestamp. Those few are compared by content.
    if (s[0] === size && s[1] === mtime && mtime < at - 2000) continue;
    if (same(inCopy, inProject)) continue; // the same content: unchanged, or already applied
    const conflict = changedInProject(rel);
    changes.push({ path: rel, kind: "modified", conflict, binary: isBinary(inCopy) });
  }
  for (const rel of Object.keys(files)) {
    if (fs.existsSync(path.join(copy, rel))) continue;
    if (!fs.existsSync(path.join(project, rel))) continue; // gone from both
    changes.push({ path: rel, kind: "deleted", conflict: changedInProject(rel), binary: false });
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

/** The change as a unified diff, project → copy. */
export function diffOf(copy: string, change: Change): string {
  if (change.binary) return `(binary file, ${change.kind})`;
  const project = projectOf(copy);
  const from = change.kind === "added" ? "/dev/null" : path.join(project, change.path);
  const to = change.kind === "deleted" ? "/dev/null" : path.join(copy, change.path);
  try {
    // diff exits 1 when the files differ, which is the normal case here.
    return execFileSync("diff", ["-u", "--label", `a/${change.path}`, "--label", `b/${change.path}`, from, to], { encoding: "utf8" });
  } catch (err) {
    const out = (err as { stdout?: string }).stdout;
    if (typeof out === "string" && out) return out;
    throw err;
  }
}

/** Lines added and removed, for the summary. */
export function countLines(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { added, removed };
}

/**
 * Apply one change to the project. Refuses a conflict: the project's file changed too, and
 * applying would lose that change. Returns what happened, for the screen.
 */
export function applyChange(copy: string, change: Change): string {
  if (change.conflict) return `skipped ${change.path}: it changed in your project too`;
  const project = projectOf(copy);
  const target = path.join(project, change.path);
  if (!landsInside(project, target)) return `skipped ${change.path}: in your project it is, or is under, a symlink to somewhere else`;
  if (change.kind === "deleted") {
    fs.rmSync(target, { force: true });
    return `deleted ${change.path}`;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const from = path.join(copy, change.path);
  fs.copyFileSync(from, target);
  fs.chmodSync(target, fs.statSync(from).mode & 0o777); // keep a script executable
  return `${change.kind === "added" ? "added" : "updated"} ${change.path}`;
}
