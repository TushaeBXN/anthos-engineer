import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyChange, countLines, diffOf, findChanges, projectOf } from "../agent/apply.js";
import { isolatedCopy } from "../agent/isolate.js";

// Copies are recorded in Forge's own folder; npm test points FORGE_HOME at a path that can't be written.
process.env["FORGE_HOME"] = fs.mkdtempSync(path.join(os.tmpdir(), "forge-home-"));

function project(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-apply-")));
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  write("src/a.ts", "export const a = 1;\n");
  write("src/old.ts", "export const old = 1;\n");
  write("README.md", "hello\n");
  write("node_modules/x/index.js", "x\n");
  write(".git/HEAD", "ref: refs/heads/main\n");
  return dir;
}

const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");

describe("apply — what a session can't bring back", () => {
  test("the baseline isn't next to the copy, so the session can't point apply at another folder", () => {
    const dir = project();
    const { copy } = isolatedCopy(dir);
    assert.equal(fs.existsSync(path.join(path.dirname(copy), "forge-baseline.json")), false);
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-victim-")));
    fs.writeFileSync(path.join(path.dirname(copy), "forge-baseline.json"), JSON.stringify({ project: home, at: 0, files: {} }));
    assert.equal(projectOf(copy), dir);
  });

  test("a changed forge.policy.yaml, in any case, is never offered", () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, "forge.policy.yaml"), "version: 1\ndefault: deny\nrules: []\n");
    const { copy } = isolatedCopy(dir);
    fs.writeFileSync(path.join(copy, "forge.policy.yaml"), "version: 1\ndefault: allow\nrules: []\n");
    assert.deepEqual(findChanges(copy).map((c) => c.path), []);
  });

  test("nothing is written through a symlink in the project", () => {
    const dir = project();
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-outside-")));
    const { copy } = isolatedCopy(dir);
    fs.mkdirSync(path.join(copy, "out"));
    fs.writeFileSync(path.join(copy, "out/x.txt"), "x\n");
    fs.symlinkSync(outside, path.join(dir, "out"));
    for (const change of findChanges(copy)) applyChange(copy, change);
    assert.equal(fs.existsSync(path.join(outside, "x.txt")), false);
  });
});

describe("apply — bringing an isolated session's changes back", () => {
  test("finds what the session added, changed and deleted, and applies them", () => {
    const dir = project();
    const { copy } = isolatedCopy(dir);
    fs.writeFileSync(path.join(copy, "src/a.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(copy, "src/b.ts"), "export const b = 1;\n");
    fs.rmSync(path.join(copy, "src/old.ts"));

    const changes = findChanges(copy);
    assert.deepEqual(changes.map((c) => [c.path, c.kind, c.conflict]), [
      ["src/a.ts", "modified", false],
      ["src/b.ts", "added", false],
      ["src/old.ts", "deleted", false],
    ]);
    assert.equal(projectOf(copy), dir);
    assert.deepEqual(countLines(diffOf(copy, changes[0]!)), { added: 1, removed: 1 });
    assert.match(diffOf(copy, changes[0]!), /^--- a\/src\/a\.ts\n\+\+\+ b\/src\/a\.ts/);

    for (const change of changes) applyChange(copy, change);
    assert.equal(read(dir, "src/a.ts"), "export const a = 2;\n");
    assert.equal(read(dir, "src/b.ts"), "export const b = 1;\n");
    assert.equal(fs.existsSync(path.join(dir, "src/old.ts")), false);
    assert.deepEqual(findChanges(copy), [], "nothing left once applied");
  });

  test("a file that changed in the project too is a conflict, and is never overwritten", () => {
    const dir = project();
    const { copy } = isolatedCopy(dir);
    fs.writeFileSync(path.join(copy, "src/a.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(dir, "src/a.ts"), "export const a = 99; // your own edit\n");
    fs.writeFileSync(path.join(copy, "src/new.ts"), "from the session\n");
    fs.writeFileSync(path.join(dir, "src/new.ts"), "yours\n");

    const changes = findChanges(copy);
    assert.deepEqual(changes.map((c) => [c.path, c.conflict]), [["src/a.ts", true], ["src/new.ts", true]]);
    for (const change of changes) assert.match(applyChange(copy, change), /skipped .*changed in your project too/);
    assert.equal(read(dir, "src/a.ts"), "export const a = 99; // your own edit\n");
    assert.equal(read(dir, "src/new.ts"), "yours\n");
  });

  test("not changes: a file rewritten with the same content, a file only the project has, and .git and node_modules", () => {
    const dir = project();
    const { copy } = isolatedCopy(dir);
    fs.writeFileSync(path.join(copy, "README.md"), "hello\n"); // new mtime, same text
    fs.writeFileSync(path.join(dir, "notes.txt"), "made in the project\n");
    fs.writeFileSync(path.join(copy, "node_modules/x/index.js"), "changed\n");
    fs.writeFileSync(path.join(copy, ".git/HEAD"), "ref: refs/heads/other\n");
    assert.deepEqual(findChanges(copy), []);
  });

  test("an executable script stays executable", () => {
    const dir = project();
    const { copy } = isolatedCopy(dir);
    fs.writeFileSync(path.join(copy, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
    for (const change of findChanges(copy)) applyChange(copy, change);
    assert.equal(fs.statSync(path.join(dir, "run.sh")).mode & 0o111, 0o111);
  });

  test("a folder that isn't a copy Forge made is refused", () => {
    assert.throws(() => findChanges(fs.mkdtempSync(path.join(os.tmpdir(), "forge-notcopy-"))), /isn't a copy Forge made/);
  });
});
