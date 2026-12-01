# Security Policy

Forge is a software engineering agent that can execute filesystem writes and shell commands. Keep a `forge.policy.yaml` in each project, the sandbox on, and a token (plus TLS) on any `forge serve` that listens beyond this machine.

## Supported Versions

Security fixes are handled on `main`. Use the latest commit.

## Deployment Guidance

- Review `forge.policy.yaml` before running in any environment. The deny-by-default policy is your primary control — understand what you are allowing before granting broad filesystem or shell access.
- Every tool call is checked against the policy (`policy/check.ts`) immediately before it runs: allow, ask the user, or deny.
- Keep API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.) out of version control. Use `.env` files or environment variable injection.
- The `.forge/` directory contains the append-only event and audit logs. Do not delete it unless you intend to reset the system model.
- Treat `agent/loop.ts` and `policy/check.ts` as the trust boundary — no other code path should run a tool.
- The shell check reads command text. Containment comes from the OS sandbox (macOS Seatbelt, Linux bubblewrap; `forge doctor` shows whether it is active), and, for stronger isolation, `--isolated` (a copy of the project, changes brought back with `forge apply`) and `--container` (commands in Docker).
- What the sandbox does not cover: MCP server processes (their calls are checked and logged, but the servers themselves run with your account's access), and anything you run yourself later, such as a script or Makefile Forge changed. Review changes before running them.
- `forge serve` listens on 127.0.0.1. Any other address requires `FORGE_GRPC_TOKEN` and TLS (`FORGE_GRPC_CERT`, `FORGE_GRPC_KEY`), or `FORGE_GRPC_INSECURE=1` on a network that is already private.

## Publishing A Fork

Before pushing a public fork, run:

```bash
git check-ignore -v .env
git grep -n -I -E "(sk-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,})" -- . ':!package-lock.json'
```

Never commit live API keys, tokens, or private configuration.

## Reporting

Please report vulnerabilities privately via [GitHub Security Advisories](https://github.com/TushaeBXN/anthos-engineer/security/advisories/new). Do not open a public issue for security vulnerabilities.
