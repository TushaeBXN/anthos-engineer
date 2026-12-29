# Playbook: Software factory

Use for multi-step feature delivery or autonomous batches where quality,
isolation, and proof matter more than raw speed. Every change follows the
six-stage loop: **Collect → Choose → Split → Build → Prove → Ship**.

## Core disciplines

1. **Design principles** — Respect existing module boundaries, keep diffs
   minimal, and prefer explicit invariants (types, policy rules, tests) over
   prose comments.
2. **Project goals** — Tie every slice to a concrete user-visible outcome and
   an explicit acceptance check before writing code.
3. **Empirical research** — Use the `explore` sub-agent (and `forge query`) to
   verify assumptions against the actual codebase before planning. Never guess
   at file paths, APIs, or behavior.

## 1. Collect & Choose

- Gather the request, relevant issues, failing tests, or logs.
- Pick one bounded objective with a clear definition of done.
- If the work is risky or touches many files, run inside an isolated workspace
  (`forge --isolated` or `forge --container`).

## 2. Split (the lead plans, workers build)

- Decompose the objective into **non-overlapping slices** (distinct files or
  modules with clear interfaces).
- Delegate codebase reconnaissance to `explore` sub-agents so the parent
  context stays small (pointers, not raw dumps).
- Delegate implementation slices to `general` sub-agents with exact file
  ownership and acceptance criteria.

## 3. Build

- Each worker implements only its assigned slice, adds or updates unit tests,
  and runs local checks before reporting back.
- Keep commits and diffs focused; do not refactor unrelated code.

## 4. Prove (no proof, no merge)

- Hand the completed diff to the independent **`verifier`** sub-agent.
- The `verifier` cannot edit files. It inspects the diff against the stated
  goal, runs the verification chain (`npx tsc --noEmit`, `npm test`, and any
  targeted reproduction commands), and returns an explicit **PASS** or **FAIL**
  verdict with command output as proof.
- If the verifier returns **FAIL**, fix the issue and re-verify. Do not merge
  or apply without a **PASS**.

## 5. Prevent repeats (a mistake happens twice, then never)

- Whenever a failure or review comment reveals a recurring class of mistake,
  encode the guardrail permanently — as a regression test, a `forge.policy.yaml`
  rule, or a concise invariant in `AGENTS.md`.

## 6. Ship

- Review the final diff and proof summary.
- Apply (`forge apply <copy>` if isolated), commit with a clear message, and
  report the outcome along with the verification evidence.

## Stop conditions

- Requirements are ambiguous or conflict with existing invariants: stop and ask.
- Verification fails after 3 fix attempts: stop and report what was tried and
  what still fails.
- Scope expands beyond the planned slices: pause and confirm before proceeding.
