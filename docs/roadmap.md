# Forge by Anthos Intelligence: plan to compete with Cloudroom

Written 2026-12-01; status updated 2026-12-01 for Forge 0.4.5. Sources: the Forge repo (v0.4.4), Cloudroom's repo and changelog (releases 165–174, Nov 24–28, 2026), and Magnitude's repo and API docs.

---

## Status

| Step | Status |
|---|---|
| 1. Magnitude provider | **Built, released in 0.4.5. Not yet run against real Magnitude** (tested against a stand-in with its real paths and model-list format) |
| 2. Browser control behind the policy | Not started |
| 3. Full computer use | Not started |
| 4. Desktop app | Not started. `forge serve` (gRPC) is ready for it |
| 5. Hosted open models | Not started |
| 6. Cloud sandboxes | **Started.** Done (on `main`): a `Workspace` interface every file and command tool goes through, `forge --isolated`, which works in a copy of the project, `forge --container`, which runs its commands in Docker, and review-and-apply of the copy's changes, with conflicts never overwritten. Still to do: sessions in the cloud |
| Content: the Discord-bot demo | Not done |

Done since this plan was written, outside its steps: the [Free Claude Code provider](../README.md#choosing-a-model), a [secret check before every push](../README.md#secret-check-before-every-push), the license change to Apache 2.0, the fixes from the [2026-12-01 audit](../README.md#audit-2026-12-01), and `edit` working on files with Windows line endings (found by comparing with claw-code; on `main`, not yet released).

**Next:** run Magnitude for real to finish step 1, then start step 2 with the `browser` tool's `open` and `read` only. Keep step 2's rule that secrets never reach the model enforced in code from the start, the way the push check is.

---

## 1. The position

Cloudroom has chosen **autonomy with no prompts**. Its README says "Agents run without approval prompts, so give each trusted user their own machine." Its recent releases remove checks: Full Access no longer asks about shell commands it can't read (169), and the Director approves stalled work on its own (171, 174).

Forge's pitch is the opposite, in one sentence:

> **An agent that does real computer work on free local models, under rules it can't break.**

Don't race Cloudroom on features: it shipped 10 releases in 5 days. Be the clear best at that one thing.

---

## 2. What Cloudroom has (late November 2026)

As of release 174. On 2026-12-01 Cloudroom is at v179: Teleport also works inside monorepos, and the phone app keeps working with the Mac off.

| Area | Cloudroom |
|---|---|
| What it is | Runs other agents (Claude Code, Codex, Pi, OpenCode and more) in cloud sandboxes, one Git branch per thread |
| App | Electron desktop app (`gui/apps/desktop`, built on BB), version 174, Mac, Windows and Linux |
| Backend | Rust service, self-hosted or at cloudroom.dev |
| Computer use | A virtual screen with Chromium in each cloud sandbox. Since release 170, it can control your Mac, with an approval card for each app |
| Browser | A bundled `browser-harness` skill. Its safety rules are written in a prompt and nothing enforces them |
| Own agent | "Cloudroom Agent" plugin on open models, which takes over when Claude Code or Codex hits a plan limit (166) |
| Autonomy | The Director wakes on a timer and unblocks stalled threads, learning from your approvals |
| Other | Teleport (moves a session between Mac and cloud), subagents nested six levels deep, cloud GPUs on demand |

## 3. What Forge has today (0.4.5)

- An agent with a policy check on every action (`policy/check.ts`), rules in YAML, and an audit log
- A shell sandbox (Seatbelt on macOS, bubblewrap on Linux)
- A secret check before every `git push`: a key in an unpushed commit stops the push
- 15 providers (including Magnitude and Free Claude Code) plus any OpenAI-compatible server, a custom `baseUrl`, and context detection for Ollama, Magnitude and FCC
- `forge doctor`, `forge serve` (gRPC), a VS Code extension, and one level of subagents
- Apache 2.0 license (MIT through 0.4.4), on npm as `forge-anthos-intelligence`

Gaps compared with Cloudroom: computer use or browser control, a desktop app, cloud sandboxes.

---

## 4. Build order (one person)

### Step 1: Magnitude provider (a few days)
Better free local models make every later step work better.
- `agent/models.ts`: add `magnitude: { weights: "open", runs: "local", baseUrl: "http://127.0.0.1:10100/inference/v1", note: "Local, free" }`, with no key, like Ollama.
- Context window: Magnitude's `GET /inference/v1/models` returns `context_length` for each model, which is the window it's actually served with. Extend `detectContextWindow()` to read it, so no manual `num_ctx` step is needed.
- `agent/doctor.ts`: if the server can't be reached, suggest "Open the Magnitude app, or run `magnitude serve`". If the model is missing, suggest `magnitude models pull <id>` (or `magnitude models list`).
- Tests: add cases to `tests/doctor.test.ts` and `tests/usage.test.ts` against a fake server, like the existing `lmstudio` ones.
- README: add a row to the providers table and a quick-start, and change "13 providers" to 14.
- Magnitude also serves an Anthropic-compatible API at `/inference/anthropic`. It isn't needed for this step.

### Step 2: Browser control behind the policy (about a week)
- A new `browser` tool and policy resource, with operations `open`, `click`, `type`, `read` and `screenshot`. Rules can limit it to certain domains, such as `discord.com`.
- Use Playwright, which is more reliable than clicking on pixels, especially for small open models.
- Use a separate browser profile by default, so the agent doesn't act as the user's logged-in accounts unless allowed.
- **Secrets never reach the model.** Forge reads values like a bot token from the page itself and saves them to an environment file git ignores. They're kept out of the conversation and the audit log. The model only sees "saved as `DISCORD_TOKEN`".
- Account actions (creating an app, inviting a bot, sending, buying, deleting) ask for approval under the `workspace-write` preset.
- Try an API or CLI first, and use the browser only when there isn't one.

### Step 3: Full computer use (after the browser)
- Off by default: `forge config set computer on` or `forge --computer "..."`.
- A loop of screenshot, decide, click or type, and screenshot again. Each step shows in the status line (`⎿ computer · click "New Application"`), and Esc takes control back.
- Works with any model that reads images: Claude, GPT, or local open-weights models through Ollama or Magnitude.
- Approval for each app, plus Forge's checks on each action, logged. That's what Cloudroom lacks.

### Step 4: Desktop app (2–3 weeks)
- Electron, because Forge is Node and the app can ship Forge inside it, with nothing else to install.
- A window that talks to `forge serve` over gRPC, which already exists.
- First version: chat, approval prompts as buttons, a live view of the policy log, and a model picker (local or hosted).
- Leave out threads, teleport and plugins for now.

### Step 5: Hosted open models
- Strong open models hosted for people without the hardware. Forge connects to it the way it connects to Ollama.

### Step 6: Cloud sandboxes (later)
- Forge in a container for each task, with the policy enforced and a diff to review before changes come back. Billed per hour.
- This needs the most infrastructure, so it comes last.

### All along: content
- First demo: **"Forge sets up a Discord bot by itself, on a local model, for $0"**, showing the policy blocking something risky.
- Keep publishing real tasks. The audience is what turns the software into income.

---

## 5. Things not to do (yet)

- Run other agents (Cloudroom's core business)
- Teleport, nested subagents, a hosted multi-user cloud
- Write for "teams" first. Write for solo developers who want real computer work without a bill or blind trust.

---

## 6. Next action

Step 1 is built. Install Magnitude, download a model, and run `forge doctor` and a real session on it. Then: **"Start step 2 of the roadmap: a `browser` tool with `open` and `read`, behind the policy."**
