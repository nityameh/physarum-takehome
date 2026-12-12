# D2: quality gates for human and agent code

```bash
npm install                        # from the repo root
npm test -w d2-quality-gates       # 78 tests, no network
# Run the test ratchet locally: report two checkouts, then compare them
npm run gate:test-report  -w d2-quality-gates -- <base-checkout> base.json
npm run gate:test-report  -w d2-quality-gates -- <pr-checkout>   head.json
npm run gate:test-ratchet -w d2-quality-gates -- base.json head.json
```

## 1. The question

Both repos ship an AGENTS.md and expect lint, tests and security scans before merge. The brief asks:

1. What is AGENTS.md for, and what goes in (and stays out) so a coding agent behaves well?
2. Which checks must run before an agent's PR is trusted, and which only before merge? What would you add?

The full written answer is in the Update 2 document. This folder implements three of the additions it proposes.

## 2. The decision

AGENTS.md is advice: an agent can ignore it. So every rule that must hold needs a check behind it. Reading both repos (ABCA `681770d5`, agentic platform `d94cc2fe`) showed three places where nothing stands behind the rule.

| Addition | Gap found | What this folder adds |
|---|---|---|
| PR pipeline | The agentic platform has **no workflow that runs on a pull request**. Its only workflow, `ecr-push.yml`, has `on: workflow_dispatch` and the `pull_request` trigger commented out. Lint, tests and gitleaks are `make` targets that AGENTS.md asks people to run. | [`templates/agentic-platform-ci.yml`](templates/agentic-platform-ci.yml): a PR pipeline split into a **trusted** job (every push: ruff, unit tests, gitleaks on the PR's commits) and a **merge-only** job (merge queue: checkov with a baseline, full-history gitleaks). |
| Guardrail gate | An agent can edit the files that steer or check it (AGENTS.md, CLAUDE.md, workflows, scanner config). ABCA lists them in CODEOWNERS, which applies to every PR and blocks only if branch protection requires code-owner review. | [`guardrails.yml`](../.github/workflows/guardrails.yml): an agent PR that touches a protected path fails until an approver, who is not the PR's author, adds `guardrails-approved`. |
| Test ratchet | ABCA opens the PR even when the agent's build failed (`pipeline.py:597-616`). The cheapest way to make a failing check pass is to delete or skip the test. | [`test-ratchet.yml`](../.github/workflows/test-ratchet.yml): fails any PR that has fewer tests, more skipped tests, or lower line coverage than the base branch, unless an approver adds `test-removal-approved`. |

Design choices:

| Choice | Why |
|---|---|
| The guardrail gate runs on **`pull_request_target`** and checks out the **base** branch only | A PR cannot rewrite the rule that judges it. The job reads PR metadata through the API and never runs PR code, because that event's token can write. |
| The test ratchet runs on `pull_request`, so it uses the PR's copy of its own code | It must run the PR's tests anyway. It is safe only because the guardrail gate protects `.github/**` and `d2-quality-gates/src/**`: an agent that weakens the ratchet trips the guardrail gate. The two gates cover each other. |
| Approval is a **label**, not a review | `pull_request_target` fires on `labeled` but not on reviews. A `pull_request_review` run would use the PR's own workflow file. ABCA's `auto-approve.yml` uses a `labeled` trigger for the same reason. |
| Approvals **expire on push** | On a `synchronize` run the label is ignored and removed. GitHub records checks per commit, so new commits stay red until an approver re-adds the label. This matches ABCA's Mergify rule "Dismiss stale approvals when new commits are pushed". |
| The author cannot approve their own PR | Otherwise an agent with label permission approves itself. |
| **No `if:` filter** on unrelated label events | A skipped job reports "skipped", which GitHub counts as a pass for a required check. Re-running costs little; a false green does not. |
| **Fail closed** | If GitHub truncates the file list (3000 files), or the API call fails, the check is red. |
| Agent detection uses **any** of: branch `bgagent/`, label `agent`, or a known author | ABCA names agent branches `bgagent/{taskId}/{slug}` (`gateway.ts:86-94`). A miss only removes the extra agent rule; a false match only asks for one more approval. Both errors are safe. |
| The ratchet applies to **every** PR, not only agents | A human deleting tests deserves the same question. |
| Coverage is compared **per workspace**, and new workspaces are ignored | Adding a new, less-covered package should not fail the PR that adds it. |

## 3. Where it plugs in (files and interfaces)

```
 pull_request_target ──► guardrails.yml ──► check-protected-paths.ts ──► protected-paths.ts
   (base code only)                         (GitHub API: files, label     ├ agent-pr.ts   (is it an agent?)
                                             events, remove stale label)  ├ glob.ts       (which paths?)
                                                                          └ approval.ts   (who approved, when?)

 pull_request ────────► test-ratchet.yml ─► test-report.ts  (base checkout) ─┐
                                            test-report.ts  (PR checkout)   ─┴► check-test-ratchet.ts ─► test-ratchet.ts
```

| File | Responsibility |
|---|---|
| [`gates.config.json`](gates.config.json) | Protected paths, agent signals, approvers, label names, coverage tolerance |
| [`src/protected-paths.ts`](src/protected-paths.ts) | Guardrail gate decision. Pure, no I/O |
| [`src/approval.ts`](src/approval.ts) | Label approval rules, shared by both gates |
| [`src/agent-pr.ts`](src/agent-pr.ts) | Is this PR from an agent? |
| [`src/glob.ts`](src/glob.ts) | Path patterns (`**`, `*`, `?`), with no dependency |
| [`src/test-ratchet.ts`](src/test-ratchet.ts) | Test ratchet decision, and Jest JSON → report |
| [`src/github.ts`](src/github.ts) | The only file that talks to GitHub |
| [`src/cli/*`](src/cli/) | Entry points the workflows call |
| [`templates/agentic-platform-ci.yml`](templates/agentic-platform-ci.yml) | The PR pipeline, for the agentic platform repo |

## 4. Data and API shapes

The test report that the test ratchet compares (one entry per workspace):

```json
{ "workspaces": { "e1-task-dependencies": {
    "total": 79, "skipped": 0, "linesPct": 97.44,
    "testIds": ["test/graph.test.ts › validateGraph a chain is valid and ..."] } } }
```

`total` and `skipped` come from Jest's `--json` (`numTotalTests`, `numPendingTests + numTodoTests`). `linesPct` comes from `coverage-summary.json`. Jest counts a skipped test in `numTotalTests`, which is why `skipped` is compared separately.

## 5. Tests

| File | What it proves |
|---|---|
| `test/protected-paths.test.ts` | The shipped list protects AGENTS.md, workflows, scanner config and the gate's own files. Renames count. Human PRs pass. Agent PRs are blocked until approved. A push voids approval. An agent's own label doesn't count. A truncated file list fails closed. |
| `test/approval.test.ts` | Approver, author and stale rules. The latest label event wins. |
| `test/test-ratchet.test.ts` | Deleted, skipped, coverage drop, coverage turned off, workspace removed. New workspaces and renames don't fail but are listed. |
| `test/workflows.test.ts` | The workflow properties the design depends on: the guardrail gate uses `pull_request_target`, has no head checkout, no skip-able `if:`, and minimal permissions. The ratchet compares against the base SHA. The template's trigger and job split. |
| `test/glob.test.ts` | The matcher, including the literal `.` and root anchoring |

End-to-end run (local, on this repo): I made a copy with `e1-task-dependencies/test/graph.test.ts` deleted and one test in `rules.test.ts` skipped. The ratchet reported "tests went from 79 to 72", "skipped 0 to 1" and "line coverage fell from 97.44% to 96.75%", named the 7 missing tests, and exited 1. On an unchanged suite it passed with exit 0.

## 6. What can go wrong

- **Replacing a real test with a trivial one** keeps the count and may keep coverage. The ratchet is a cheap first line, not a measure of test quality. Mutation testing would be the next step.
- **Label race:** if an approver labels and someone pushes a moment later, the `labeled` run may see the old commit. The `synchronize` run for the new commit still fails, and checks are per commit, so the merge stays blocked.
- **Bootstrap:** `pull_request_target` reads the workflow file from the base branch, so on the PR that adds the guardrail gate (#6) the check does not run at all. It applies from the next PR. The workflow's "gate exists on the base branch" step covers a repo that has the workflow but not yet the gate's code.
- **Who can label:** the approval assumes agents' tokens can't add labels as an approver. ABCA's agent runs as its own GitHub identity, which is not in `approvers`.
- **Gates must be required checks.** A red check that isn't required in branch protection is only a warning.
- **The template has not been run in the agentic platform repo.** Its YAML shape is tested, and the commands are the repo's own `make` targets. The first checkov run will likely report existing findings, so the template fails only on new ones once a baseline is committed.

## 7. Mapping to the real repos

| Here | ABCA `681770d5` | Agentic platform `d94cc2fe` |
|---|---|---|
| PR pipeline template | Already has `build.yml` and `security-pr.yml` on `pull_request` + `merge_group` | Becomes `.github/workflows/ci.yml`. Today only `ecr-push.yml` exists, with `on: workflow_dispatch` |
| Guardrail gate: protected list | Mirrors `.github/CODEOWNERS` (admin-only paths) | Same list; it has 7 AGENTS.md files (root + 6 folders) and no CODEOWNERS |
| Guardrail gate: agent detection | `bgagent/{taskId}/{slug}`, `cdk/src/handlers/shared/gateway.ts:86-94` | n/a (no coding agent) |
| Guardrail gate: approval expiry | `.mergify.yml:20-25`, dismiss approvals on push; `auto-approve.yml`, `labeled` trigger | n/a |
| Test ratchet | Would run beside `build`; ABCA already ratchets SAST "to new findings" (`security:sast:range`). This applies the same idea to tests | `pytest --json-report` would replace Jest's `--json` in `test-report.ts` |

## 8. What I verified myself

I asked the AI to prove each claim with the file and the code, and checked the evidence before keeping the claim.

- **No PR checks in the agentic platform.** `.github/workflows/` holds only `ecr-push.yml`. Its active trigger is `workflow_dispatch`, and the `pull_request` trigger is commented out (`:3-12`). A search for other CI configuration (GitLab, CodeBuild, Jenkins, CircleCI, pre-commit) found none. I limited the claim to "nothing in the repository": org-level rules or an external pipeline would not be visible.
- **The agentic platform's AGENTS.md isn't loaded at launch.** A byte dump of its `CLAUDE.md` shows 13 bytes, `See AGENTS.md`. Claude Code's memory docs say AGENTS.md is read directly only when no CLAUDE.md exists, and that only `@path` lines are imported. This comes from the docs; running `/memory` in that repo would confirm it.
- **An AI claim I corrected.** The first draft said "ABCA's agent reads CLAUDE.md, not AGENTS.md", based on `discover_project_config` (`prompt_builder.py:208-217`). Tracing its result showed it only feeds a log line (`pipeline.py:1460-1466`). The loading is done by the Claude Code CLI (`runner.py:601`, `setting_sources=["project"]`), pinned at 2.1.319 (`Dockerfile:128`), and that version can read AGENTS.md. `managed-settings.json` does not change this. What remains true is the logging gap, so the answer now says that.
- **ABCA's merge path.** The PR is opened whatever verification returns (`pipeline.py:597-616`). Mergify's merge conditions list only `build` (`.mergify.yml:4-7`). Approvals are dismissed on push (`:20-25`). Auto-approve runs on `labeled` only, never for forks. Agent branches are `bgagent/{taskId}/{slug}` (`gateway.ts:86-94`).
- **The agentic platform's files:** 7 AGENTS.md files and no CODEOWNERS. A personal path is committed in `.claude/settings.json`.
- **The implementation, by running it.**
  - 188 tests pass.
  - The ratchet blocked a deleted test file, a skipped test, a `todo`, emptied test bodies and a removed package. It passed unchanged, added and renamed tests.
  - The guardrail gate, against the real GitHub API, blocked an agent PR editing workflows and passed a human PR and an agent PR that touched ordinary code.
  - On GitHub, the test ratchet passed on PR #6.
  - The template's gitleaks command ran clean on the agentic-platform clone.
- **A second AI mistake, caught on GitHub.** The first PR description said the guardrail gate would print a notice on its own PR. It did not run at all, because `pull_request_target` reads the workflow from the base branch. The docs were corrected.
- **Not verified:**
  - Branch protection settings of either repo.
  - The guardrail gate as a live GitHub check: it first runs on the PR after #6.
  - The template's ruff, pytest and checkov steps.
  - actionlint on the workflow files.
