/**
 * Verification chain — runs after every agent-executed change.
 * Auto-detects Node/TypeScript, Rust, Go, Python, and Swift stacks and runs
 * typecheck/build → tests → lint. All stages run even if an earlier one fails.
 * Runs through a Workspace (agent/workspace.ts), so it checks wherever the tools are working.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hostWorkspace, type Workspace } from "../agent/workspace.js";

export type StageName =
  | "tsc"
  | "test"
  | "lint"
  | "cargo-check"
  | "cargo-test"
  | "cargo-clippy"
  | "go-vet"
  | "go-test"
  | "golangci-lint"
  | "py-type"
  | "pytest"
  | "ruff"
  | "swift-build"
  | "swift-test"
  | "swiftlint";

export interface StageResult {
  stage: StageName;
  passed: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  skipped: boolean;
  skipReason?: string;
}

export interface ChainResult {
  passed: boolean; // true only when every non-skipped stage passed
  stages: StageResult[];
  /** SHA-256 of `git diff HEAD` at the moment verification completed.
   *  The git executor compares this against the working tree before committing
   *  to detect changes made after verification passed. */
  diffHash: string;
}

/** Returned by runVerificationChain; passed into executor/git.ts commit(). */
export type VerifyGate = Pick<ChainResult, "passed" | "diffHash">;

async function runStage(
  stage: StageName,
  binary: string,
  args: string[],
  workspace: Workspace,
): Promise<StageResult> {
  const start = Date.now();
  // Each stage runs inside the sandbox, like any command Forge runs.
  const result = await workspace.exec(binary, args, { timeoutMs: 120_000 });
  if ("error" in result) return { stage, passed: false, stdout: "", stderr: result.error, durationMs: 0, skipped: false };
  const durationMs = Date.now() - start;
  if (result.setAside) {
    return { stage, passed: false, stdout: result.stdout, stderr: `${result.stderr}\n${result.setAside}`.trim(), durationMs, skipped: false };
  }
  if (result.code === 0) return { stage, passed: true, stdout: result.stdout, stderr: result.stderr, durationMs, skipped: false };
  const why = result.timedOut ? `${binary} timed out` : `${binary} exited with code ${result.code ?? 1}`;
  return { stage, passed: false, stdout: result.stdout, stderr: result.stderr || why, durationMs, skipped: false };
}

function skip(stage: StageName, reason: string): StageResult {
  return { stage, passed: true, stdout: "", stderr: "", durationMs: 0, skipped: true, skipReason: reason };
}

/**
 * The default JS/TS commands, as one shell line, so the policy can check verify like any
 * other command: each part is checked on its own (a rule for "npm test" covers the test stage).
 */
export const VERIFY_COMMANDS = "npx tsc --noEmit && npm test && npx eslint .";

const ESLINT_CONFIGS = [
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.json",
  ".eslintrc.yaml",
  ".eslintrc.yml",
  "eslint.config.js",
  "eslint.config.mjs",
];

/**
 * Commands that `runVerificationChain` will run in `cwd`, joined with `&&` for policy checks.
 * Falls back to `VERIFY_COMMANDS` when `cwd` is omitted or no stack marker is found.
 */
export function verifyCommands(cwd?: string): string {
  if (!cwd) return VERIFY_COMMANDS;
  const has = (rel: string) => fs.existsSync(path.join(cwd, rel));
  const cmds: string[] = [];

  if (has("tsconfig.json")) cmds.push("npx tsc --noEmit");
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> };
      if (pkg.scripts?.test) cmds.push("npm test");
    } catch {
      // Ignore unreadable package.json here; runVerificationChain reports it.
    }
  }
  if (ESLINT_CONFIGS.some(has)) cmds.push("npx eslint .");

  if (has("Cargo.toml")) {
    cmds.push("cargo check --all-targets", "cargo test", "cargo clippy --all-targets");
  }
  if (has("go.mod")) {
    cmds.push("go vet ./...", "go test ./...");
    if (has(".golangci.yml") || has(".golangci.yaml")) cmds.push("golangci-lint run");
  }
  if (has("pyproject.toml") || has("pytest.ini") || has("setup.py") || has("requirements.txt")) {
    const pyproject = has("pyproject.toml") ? fs.readFileSync(path.join(cwd, "pyproject.toml"), "utf8") : "";
    if (has("mypy.ini") || pyproject.includes("[tool.mypy]")) cmds.push("mypy .");
    else if (has("pyrightconfig.json") || pyproject.includes("[tool.pyright]")) cmds.push("pyright");
    cmds.push(has("pytest.ini") || has("tests") || pyproject.includes("[tool.pytest") ? "pytest" : "python3 -m unittest");
    if (has("ruff.toml") || has(".ruff.toml") || pyproject.includes("[tool.ruff]")) cmds.push("ruff check .");
  }
  if (has("Package.swift")) {
    cmds.push("swift build", "swift test");
    if (has(".swiftlint.yml")) cmds.push("swiftlint");
  }

  return cmds.length > 0 ? cmds.join(" && ") : VERIFY_COMMANDS;
}

/** Run the chain in a workspace, or in a folder on this machine. */
export async function runVerificationChain(where: string | Workspace = process.cwd()): Promise<ChainResult> {
  const workspace = typeof where === "string" ? hostWorkspace(where) : where;
  const stages: StageResult[] = [];

  const hasTsconfig = await workspace.exists("tsconfig.json");
  const hasPkg = await workspace.exists("package.json");
  let hasEslint = false;
  for (const f of ESLINT_CONFIGS) if (await workspace.exists(f)) hasEslint = true;

  const hasRust = await workspace.exists("Cargo.toml");
  const hasGo = await workspace.exists("go.mod");
  const hasPyproject = await workspace.exists("pyproject.toml");
  const hasPython =
    hasPyproject ||
    (await workspace.exists("pytest.ini")) ||
    (await workspace.exists("setup.py")) ||
    (await workspace.exists("requirements.txt"));
  const hasSwift = await workspace.exists("Package.swift");

  const hasAnyOther = hasRust || hasGo || hasPython || hasSwift;
  const runNode = hasTsconfig || hasPkg || hasEslint || !hasAnyOther;

  if (runNode) {
    // Stage 1 — type check
    const localTsc = workspace.resolve("node_modules/.bin/tsc");
    if (!hasTsconfig) {
      stages.push(skip("tsc", "No tsconfig.json found"));
    } else if (await workspace.exists(localTsc)) {
      stages.push(await runStage("tsc", localTsc, ["--noEmit", "--pretty", "false"], workspace));
    } else {
      stages.push(await runStage("tsc", "npx", ["--no-install", "tsc", "--noEmit", "--pretty", "false"], workspace));
    }

    // Stage 2 — test runner (read test script from package.json)
    if (hasPkg) {
      const pkg = JSON.parse(await workspace.readFile("package.json")) as { scripts?: Record<string, string> };
      if (pkg.scripts?.test) {
        stages.push(await runStage("test", "npm", ["test"], workspace));
      } else {
        stages.push(skip("test", "No test script in package.json"));
      }
    } else {
      stages.push(skip("test", "No package.json found"));
    }

    // Stage 3 — lint (only if a config exists)
    if (hasEslint) {
      stages.push(await runStage("lint", "npx", ["eslint", ".", "--ext", ".ts,tsx"], workspace));
    } else {
      stages.push(skip("lint", "No ESLint config found"));
    }
  }

  if (hasRust) {
    stages.push(await runStage("cargo-check", "cargo", ["check", "--all-targets"], workspace));
    stages.push(await runStage("cargo-test", "cargo", ["test"], workspace));
    stages.push(await runStage("cargo-clippy", "cargo", ["clippy", "--all-targets"], workspace));
  }

  if (hasGo) {
    stages.push(await runStage("go-vet", "go", ["vet", "./..."], workspace));
    stages.push(await runStage("go-test", "go", ["test", "./..."], workspace));
    if ((await workspace.exists(".golangci.yml")) || (await workspace.exists(".golangci.yaml"))) {
      stages.push(await runStage("golangci-lint", "golangci-lint", ["run"], workspace));
    }
  }

  if (hasPython) {
    const pyproject = hasPyproject ? await workspace.readFile("pyproject.toml").catch(() => "") : "";
    if ((await workspace.exists("mypy.ini")) || pyproject.includes("[tool.mypy]")) {
      stages.push(await runStage("py-type", "mypy", ["."], workspace));
    } else if ((await workspace.exists("pyrightconfig.json")) || pyproject.includes("[tool.pyright]")) {
      stages.push(await runStage("py-type", "pyright", [], workspace));
    }
    const usePytest =
      (await workspace.exists("pytest.ini")) ||
      (await workspace.exists("tests")) ||
      pyproject.includes("[tool.pytest");
    stages.push(
      usePytest
        ? await runStage("pytest", "pytest", [], workspace)
        : await runStage("pytest", "python3", ["-m", "unittest"], workspace),
    );
    if ((await workspace.exists("ruff.toml")) || (await workspace.exists(".ruff.toml")) || pyproject.includes("[tool.ruff]")) {
      stages.push(await runStage("ruff", "ruff", ["check", "."], workspace));
    }
  }

  if (hasSwift) {
    stages.push(await runStage("swift-build", "swift", ["build"], workspace));
    stages.push(await runStage("swift-test", "swift", ["test"], workspace));
    if (await workspace.exists(".swiftlint.yml")) {
      stages.push(await runStage("swiftlint", "swiftlint", [], workspace));
    }
  }

  const passed = stages.filter((s) => !s.skipped).every((s) => s.passed);

  // Record the diff state at the moment verification completes so commits
  // can reject a stale gate (something changed after verification passed).
  // Include git status --porcelain so untracked files are also detected.
  let hash = "";
  // Forge's own fixed, read-only git commands: not model-chosen, so outside the sandbox as before.
  const diff = await workspace.exec("git", ["diff", "HEAD"], { timeoutMs: 15_000, sandbox: false });
  const status = await workspace.exec("git", ["status", "--porcelain"], { timeoutMs: 15_000, sandbox: false });
  if (!("error" in diff) && !("error" in status) && diff.code === 0 && status.code === 0) {
    hash = createHash("sha256").update(diff.stdout.trim() + "\n" + status.stdout.trim()).digest("hex");
  }
  // Otherwise not a git repo or no git: the gate still works, and the hash is empty.

  return { passed, stages, diffHash: hash };
}

// Pretty-print a ChainResult to stdout
export function printChainResult(result: ChainResult): void {
  const SEP = "─".repeat(44);
  console.log(`\nVERIFICATION CHAIN`);
  console.log(SEP);

  for (const stage of result.stages) {
    if (stage.skipped) {
      console.log(`  SKIP  ${stage.stage.padEnd(13)}  ${stage.skipReason}`);
      continue;
    }
    const icon = stage.passed ? "  PASS" : "  FAIL";
    console.log(`${icon}  ${stage.stage.padEnd(13)}  (${stage.durationMs}ms)`);
    if (!stage.passed) {
      const output = (stage.stderr || stage.stdout).trim().slice(0, 800);
      for (const line of output.split("\n").slice(0, 20)) {
        console.log(`         ${line}`);
      }
    }
  }

  console.log(SEP);
  console.log(result.passed ? "  All checks passed.\n" : "  FAILED — changes not accepted.\n");
}
