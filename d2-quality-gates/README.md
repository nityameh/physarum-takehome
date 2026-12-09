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

| # | Gap found | What this folder adds |
|---|---|---|
| 1 | The agentic platform has **no workflow that runs on a pull request**. Its only workflow, `ecr-push.yml`, has `on: workflow_dispatch` and the `pull_request` trigger commented out. Lint, tests and gitleaks are `make` targets that AGENTS.md asks people to run. | [`templates/agentic-platform-ci.yml`](templates/agentic-platform-ci.yml): a PR pipeline split into a **trusted** job (every push: ruff, unit tests, gitleaks on the PR's commits) and a **merge-only** job (merge queue: checkov with a baseline, full-history gitleaks). |
| 8 | An agent can edit the files that steer or check it (AGENTS.md, CLAUDE.md, workflows, scanner config). ABCA lists them in CODEOWNERS, which applies to every PR and blocks only if branch protection requires code-owner review. | **Gate 8**, [`guardrails.yml`](../.github/workflows/guardrails.yml): an agent PR that touches a protected path fails until an approver, who is not the PR's author, adds `guardrails-approved`. |
| 9 | ABCA opens the PR even when the agent's build failed (`pipeline.py:597-616`). The cheapest way to make a failing check pass is to delete or skip the test. | **Gate 9**, [`test-ratchet.yml`](../.github/workflows/test-ratchet.yml): fails any PR that has fewer tests, more skipped tests, or lower line coverage than the base branch, unless an approver adds `test-removal-approved`. |

Design choices:

| Choice | Why |
|---|---|
| Gate 8 runs on **`pull_request_target`** and checks out the **base** branch only | A PR cannot rewrite the rule that judges it. The job reads PR metadata through the API and never runs PR code, because that event's token can write. |
| Gate 9 runs on `pull_request`, so it uses the PR's copy of its own code | It must run the PR's tests anyway. It is safe only because gate 8 protects `.github/**` and `d2-quality-gates/src/**`: an agent that weakens gate 9 trips gate 8. The two gates cover each other. |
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
| [`src/protected-paths.ts`](src/protected-paths.ts) | Gate 8 decision. Pure, no I/O |
| [`src/approval.ts`](src/approval.ts) | Label approval rules, shared by both gates |
| [`src/agent-pr.ts`](src/agent-pr.ts) | Is this PR from an agent? |
| [`src/glob.ts`](src/glob.ts) | Path patterns (`**`, `*`, `?`), with no dependency |
| [`src/test-ratchet.ts`](src/test-ratchet.ts) | Gate 9 decision, and Jest JSON → report |
| [`src/github.ts`](src/github.ts) | The only file that talks to GitHub |
| [`src/cli/*`](src/cli/) | Entry points the workflows call |
| [`templates/agentic-platform-ci.yml`](templates/agentic-platform-ci.yml) | Item 1, for the agentic platform repo |

## 4. Data and API shapes

The test report that gate 9 compares (one entry per workspace):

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
| `test/workflows.test.ts` | The workflow properties the design depends on: gate 8 uses `pull_request_target`, has no head checkout, no skip-able `if:`, and minimal permissions. Gate 9 compares against the base SHA. The template's trigger and job split. |
| `test/glob.test.ts` | The matcher, including the literal `.` and root anchoring |

End-to-end run (local, on this repo): I made a copy with `e1-task-dependencies/test/graph.test.ts` deleted and one test in `rules.test.ts` skipped. The ratchet reported "tests went from 79 to 72", "skipped 0 to 1" and "line coverage fell from 97.44% to 96.75%", named the 7 missing tests, and exited 1. On an unchanged suite it passed with exit 0.

## 6. What can go wrong

- **Replacing a real test with a trivial one** keeps the count and may keep coverage. The ratchet is a cheap first line, not a measure of test quality. Mutation testing would be the next step.
- **Label race:** if an approver labels and someone pushes a moment later, the `labeled` run may see the old commit. The `synchronize` run for the new commit still fails, and checks are per commit, so the merge stays blocked.
- **Bootstrap:** `pull_request_target` reads the workflow file from the base branch, so on the PR that adds gate 8 (#6) the check does not run at all. It applies from the next PR. The workflow's "gate exists on the base branch" step covers a repo that has the workflow but not yet the gate's code.
- **Who can label:** the approval assumes agents' tokens can't add labels as an approver. ABCA's agent runs as its own GitHub identity, which is not in `approvers`.
- **Gates must be required checks.** A red check that isn't required in branch protection is only a warning.
- **The template has not been run in the agentic platform repo.** Its YAML shape is tested, and the commands are the repo's own `make` targets. The first checkov run will likely report existing findings, so the template fails only on new ones once a baseline is committed.

## 7. Mapping to the real repos

| Here | ABCA `681770d5` | Agentic platform `d94cc2fe` |
|---|---|---|
| Item 1 template | Already has `build.yml` and `security-pr.yml` on `pull_request` + `merge_group` | Becomes `.github/workflows/ci.yml`. Today only `ecr-push.yml` exists, with `on: workflow_dispatch` |
| Gate 8 protected list | Mirrors `.github/CODEOWNERS` (admin-only paths) | Same list; it has 7 AGENTS.md files (root + 6 folders) and no CODEOWNERS |
| Gate 8 agent detection | `bgagent/{taskId}/{slug}`, `cdk/src/handlers/shared/gateway.ts:86-94` | n/a (no coding agent) |
| Gate 8 approval-expiry rule | `.mergify.yml:20-25`, dismiss approvals on push; `auto-approve.yml`, `labeled` trigger | n/a |
| Gate 9 | Would run beside `build`; ABCA already ratchets SAST "to new findings" (`security:sast:range`). This applies the same idea to tests | `pytest --json-report` would replace Jest's `--json` in `test-report.ts` |

## 8. What I verified myself

- `ecr-push.yml` is the only workflow in the agentic platform, and its active trigger is `workflow_dispatch` (lines 3-5). I searched for other CI systems (GitLab, CodeBuild, Jenkins, CircleCI, pre-commit) and found none.
- ABCA's `.mergify.yml:4-7` merge conditions list `status-success=build` only.
- ABCA's PR step runs after verification whatever its result (`pipeline.py:597-616`). An undeclared `verify_lint` never gates.
- The ratchet's end-to-end behaviour, by running it locally (section 5).
- **Not verified:** branch protection settings of either repo (not visible in the files), and a live run of the template.
