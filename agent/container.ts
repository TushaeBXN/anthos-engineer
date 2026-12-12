/**
 * `forge --container`: an isolated copy of the project (agent/isolate.ts), with commands run in a
 * Linux container instead of on this machine.
 *
 * One container per session, started from an image (forge config set containerImage <image>). Only
 * the copy is mounted, at the same path it has here, so a path means the same file to Forge's file
 * tools and to commands. Your project, your home folder and the rest of this machine aren't in the
 * container. It runs as your user, with every Linux capability dropped and no way to gain privileges.
 * The internet follows `sandboxNetwork` (on by default; off gives the container no network at all).
 * Forge removes the container when the session ends; the copy stays, for you to review.
 *
 * Works with anything that speaks the docker command: Docker Desktop, Colima, Podman's docker alias.
 */
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { containerImage, sandboxSettings } from "./models.js";
import { isolatedCopy, type IsolatedCopy } from "./isolate.js";
import { createBackgroundProcess, type ExecResult, type Workspace } from "./workspace.js";

/** Where docker usually is, when it isn't on PATH (Docker Desktop puts it in ~/.docker/bin). */
const DOCKER_PLACES = [
  path.join(os.homedir(), ".docker", "bin", "docker"),
  "/Applications/Docker.app/Contents/Resources/bin/docker",
  "/usr/local/bin/docker",
  "/opt/homebrew/bin/docker",
  "/usr/bin/docker",
];

/** The docker command, or null when there isn't one. */
export function findDocker(): string | null {
  try {
    execFileSync("docker", ["--version"], { stdio: "ignore" });
    return "docker";
  } catch {
    return DOCKER_PLACES.find((place) => fs.existsSync(place)) ?? null;
  }
}

export interface ContainerSession extends IsolatedCopy {
  image: string;
  /** The container's name, for `docker ps`. */
  name: string;
  network: boolean;
  /** Remove the container. The copy stays. */
  close(): Promise<void>;
}

/** Copy the project, start a container on the copy, and return a workspace that runs commands in it. */
export function containerSession(project: string, env: Record<string, string | undefined> = process.env): ContainerSession {
  const docker = findDocker();
  if (!docker) {
    throw new Error("forge --container needs Docker (or Colima or Podman). Install it, start it, and check that `docker info` works.");
  }
  try {
    execFileSync(docker, ["info"], { stdio: "ignore", timeout: 20_000 });
  } catch {
    throw new Error("Docker is installed but not running. Start Docker Desktop (or `colima start`), then try again.");
  }

  const image = containerImage(env);
  const network = sandboxSettings(env).network;
  const isolated = isolatedCopy(project);
  const name = `forge-${crypto.randomBytes(4).toString("hex")}`;
  const user = typeof process.getuid === "function" ? `${process.getuid()}:${process.getgid!()}` : undefined;
  const args = [
    "run", "--detach", "--rm", "--name", name,
    "--volume", `${isolated.copy}:${isolated.copy}`,
    "--workdir", isolated.copy,
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--env", "HOME=/tmp",
    ...(user ? ["--user", user] : []),
    ...(network ? [] : ["--network", "none"]),
    image, "sleep", "infinity",
  ];
  try {
    // The first run downloads the image, which can take a while.
    execFileSync(docker, args, { stdio: ["ignore", "ignore", "pipe"], timeout: 600_000 });
  } catch (err) {
    const why = String((err as { stderr?: Buffer }).stderr ?? (err as Error).message).trim().split("\n").pop();
    throw new Error(`Couldn't start a container from ${image}: ${why}`);
  }

  // If Forge exits without closing the session (Ctrl+C, a crash), don't leave the container running.
  const remove = () => {
    try {
      execFileSync(docker, ["rm", "--force", name], { stdio: "ignore", timeout: 15_000 });
    } catch {
      // Already gone.
    }
  };
  process.once("exit", remove);

  const host = isolated.workspace;
  const workspace: Workspace = {
    ...host,
    exec(file, args, options) {
      // Forge's own read-only commands (git diff for verify) still run here, on the copy.
      if (options.sandbox === false) return host.exec(file, args, options);
      return new Promise((done) => {
        execFile(
          docker,
          ["exec", "--workdir", isolated.copy, name, file, ...args],
          { timeout: options.timeoutMs, maxBuffer: options.maxBuffer ?? 10_000_000 },
          (error, stdout, stderr) => {
            const result: ExecResult = {
              stdout: String(stdout),
              stderr: String(stderr),
              code: error ? (error.killed ? null : typeof error.code === "number" ? error.code : 1) : 0,
              timedOut: error?.killed === true,
              setAside: "",
              hint: "",
            };
            done(result);
          },
        );
      });
    },
    spawnBackground(file, args, options = {}) {
      return Promise.resolve(
        createBackgroundProcess(
          docker,
          ["exec", "--workdir", isolated.copy, name, file, ...args],
          isolated.copy,
          options.maxBuffer ?? 200_000,
        ),
      );
    },
  };

  return {
    ...isolated,
    workspace,
    image,
    name,
    network,
    close: () =>
      new Promise((done) => {
        process.removeListener("exit", remove);
        execFile(docker, ["rm", "--force", name], () => done());
      }),
  };
}
