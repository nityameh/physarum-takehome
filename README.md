# Physarum take-home: agent platforms and background coding agents

Standalone implementations and write-ups for the Physarum final-round take-home.
The two platforms studied are:

- **ABCA**, background coding agents on AWS: [aws-samples/sample-autonomous-cloud-coding-agents](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents), read at commit `681770d5`.
- **Agentic platform**: [aws-samples/sample-agentic-platform](https://github.com/aws-samples/sample-agentic-platform/tree/d94cc2fe58f530e47a1c51e032fa30f269690198), pinned at `d94cc2fe`.

> **Per the recruiter's note, these are standalone implementations in a separate repo rather than changes to the provided repos.** Each one runs on its own (`npm test`, no AWS account), and its README maps every file back to the ABCA or agentic-platform file it would replace or plug into. The [summary below](#how-each-implementation-maps-to-the-real-repos) shows the correlation at a glance.

Each folder holds one answer.

## Index

| Question | Folder | Kind | Pull request |
|---|---|---|---|
| U1, U2, U3: understand the platforms | `update-1-understand/` | Write-up | _added with Update 1_ |
| **E1: run tasks one after another, with dependencies** | [`e1-task-dependencies/`](e1-task-dependencies/) | Code + 79 tests + demo | [#1](https://github.com/nityameh/physarum-takehome/pull/1) (merged) |
| **E5: ask a human before a risky action** | [`e5-approval-demo/`](e5-approval-demo/) | Python + PostgreSQL code + 22 tests + demo | [#8](https://github.com/nityameh/physarum-takehome/pull/8) |
| **D2: quality gates for human and agent code** | [`d2-quality-gates/`](d2-quality-gates/) | 2 CI gates + agentic-platform CI template + 78 tests | [#6](https://github.com/nityameh/physarum-takehome/pull/6) |
| **P2: see one request across services (ABCA)** | [`p2-run-tracing/`](p2-run-tracing/) | Code + 43 tests + demo | [#7](https://github.com/nityameh/physarum-takehome/pull/7) |
| **J1: judge the AI's dependency design** | [`j1-judge-dependency-design/`](j1-judge-dependency-design/) | Naive design + 3 tests run against it and E1 + report | [#5](https://github.com/nityameh/physarum-takehome/pull/5) (merged) |
| J3 + reflection | `update-3-judge/` | Write-up | _planned_ |

## How each implementation maps to the real repos

Standalone code runs here; it would run there. Each implementation copies the real repo's structure and swaps the cloud pieces (DynamoDB, Lambda, the agent runtime) for small interfaces. Plugging it back in means writing one adapter per interface. The logic itself does not change.

| Implementation | Real repo | Part it corresponds to | Where it would plug in |
|---|---|---|---|
| **E1** task dependencies | ABCA `681770d5` | The orchestration engine: graph table, stream reconciler, conditional claim, stranded sweep | A new plan API next to `create-task.ts`, routes in `constructs/task-api.ts`, and the orchestration handlers below |
| **E5** human approval | Agentic platform `d94cc2fe` (code); ABCA `681770d5` (proposed changes in the write-up) | The platform has no approval step and its chat agent is an in-memory singleton. The code adds a refund agent whose risky tool only creates a proposal; a person approves the exact payload by its hash; an executor runs it once. | A new `service/approval_gateway/` next to the memory gateway, a gated tool in `tool/`, and a stateless agent controller with a version check on `session_context`; see [`e5-approval-demo/FIT.md`](e5-approval-demo/FIT.md) and [`docs/IMPLEMENTATION.md`](e5-approval-demo/docs/IMPLEMENTATION.md) |
| **D2** quality gates | ABCA `681770d5` + agentic platform `d94cc2fe` | Merge gates: ABCA's CODEOWNERS, Mergify and `auto-approve.yml`; the agentic platform's missing PR pipeline | The guardrail gate and the test ratchet run here as [`guardrails.yml`](.github/workflows/guardrails.yml) and [`test-ratchet.yml`](.github/workflows/test-ratchet.yml); the PR pipeline template becomes the agentic platform's `.github/workflows/ci.yml`. See [`d2-quality-gates/README.md` §7](d2-quality-gates/README.md#7-mapping-to-the-real-repos) |
| **P2** request tracing and safe replay | ABCA `681770d5` | Progress events, `--trace`, `bgagent replay`: one trace id end to end, memory provenance, content-hashed versions, replay from recorded tools | `create-task-core.ts`, `EventCorrelation` in `orchestrator.ts`, `agentcore-strategy.ts`, `memory.ts`, `prompt-version.ts`, `get-task-replay.ts`; see [`p2-run-tracing/README.md` §7](p2-run-tracing/README.md#7-mapping-to-abca-commit-681770d5) |
| **J1** dependency-design judge | ABCA `681770d5` | The same engine as E1, judged: event-driven reconciler vs a scan-only design | No new plug-in point. It runs the AI's design and E1 side by side; see [`j1-judge-dependency-design/README.md` §7](j1-judge-dependency-design/README.md#7-mapping-to-abca-commit-681770d5) |

### E1, file by file

Links point to ABCA at the pinned commit. The full table, including data shapes, is in [`e1-task-dependencies/README.md` §3 and §7](e1-task-dependencies/README.md#3-where-it-plugs-in-files-and-interfaces).

| Our file | ABCA file it stands in for | What changed vs ABCA |
|---|---|---|
| [`src/types.ts`](e1-task-dependencies/src/types.ts) | [`cdk/src/handlers/shared/orchestration-store.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/681770d5095e21c805d9678d94a9b2ccdc8b8e03/cdk/src/handlers/shared/orchestration-store.ts) (`OrchestrationChildRow`, `ChildStatus`) | Adds `awaiting_merge`, `attempt`, PR fields |
| [`src/graph.ts`](e1-task-dependencies/src/graph.ts) | [`cdk/src/handlers/shared/orchestration-dag.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/681770d5095e21c805d9678d94a9b2ccdc8b8e03/cdk/src/handlers/shared/orchestration-dag.ts) (`validateDag`) | Same checks; the cycle error names its path (`a → b → a`) |
| [`src/store.ts`](e1-task-dependencies/src/store.ts) | [`cdk/src/constructs/orchestration-table.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/681770d5095e21c805d9678d94a9b2ccdc8b8e03/cdk/src/constructs/orchestration-table.ts) | `updateIf` = DynamoDB `UpdateItem` + `ConditionExpression` |
| [`src/finish-rule.ts`](e1-task-dependencies/src/finish-rule.ts) | The "finished" rule, copied 3 times: [`orchestration-reconcile.ts:84`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/681770d5095e21c805d9678d94a9b2ccdc8b8e03/cdk/src/handlers/shared/orchestration-reconcile.ts#L84), [`orchestration-reconciler.ts:1195`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/681770d5095e21c805d9678d94a9b2ccdc8b8e03/cdk/src/handlers/orchestration-reconciler.ts#L1195), [`reconcile-stranded-orchestrations.ts:107`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/681770d5095e21c805d9678d94a9b2ccdc8b8e03/cdk/src/handlers/reconcile-stranded-orchestrations.ts#L107) | One copy; a missing build result is **not** a pass |
| [`src/base-branch.ts`](e1-task-dependencies/src/base-branch.ts) | [`cdk/src/handlers/shared/orchestration-base-branch.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/681770d5095e21c805d9678d94a9b2ccdc8b8e03/cdk/src/handlers/shared/orchestration-base-branch.ts) (`selectBaseBranch`) | Adds `finish_on: merged` (start from `main` after the merge) |
| [`src/release.ts`](e1-task-dependencies/src/release.ts) | [`cdk/src/handlers/shared/orchestration-release.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/681770d5095e21c805d9678d94a9b2ccdc8b8e03/cdk/src/handlers/shared/orchestration-release.ts) (`releaseChild`) | Same claim; a retry continues on the open PR instead of opening a new branch |
| [`src/reconciler.ts`](e1-task-dependencies/src/reconciler.ts) | [`cdk/src/handlers/orchestration-reconciler.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/681770d5095e21c805d9678d94a9b2ccdc8b8e03/cdk/src/handlers/orchestration-reconciler.ts) | Also handles PR closed (abandoned) or merged, in any order relative to the task finishing |
| [`src/sweep.ts`](e1-task-dependencies/src/sweep.ts) | [`cdk/src/handlers/reconcile-stranded-orchestrations.ts`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/681770d5095e21c805d9678d94a9b2ccdc8b8e03/cdk/src/handlers/reconcile-stranded-orchestrations.ts) | Same role: lost events, stuck claims |
| [`src/plan-api.ts`](e1-task-dependencies/src/plan-api.ts), [`src/request.ts`](e1-task-dependencies/src/request.ts) | **New.** ABCA's [`declarativeGraphSource`](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/681770d5095e21c805d9678d94a9b2ccdc8b8e03/cdk/src/handlers/shared/orchestration-graph-source.ts) was built for this but has no caller | `POST/GET/DELETE /v1/plans`, `POST .../retry` |

## How to review

Each code folder has a README with the same sections, in this order:

1. The question
2. The decision
3. Where it plugs in (files and interfaces)
4. Data and API shapes
5. Tests
6. What can go wrong
7. Mapping to ABCA
8. What I verified myself

Each pull request description follows the same order: summary, why this design, the three files to read first, tests, and what I verified myself.

## Run everything

```bash
npm install
npm test
```

You need Node 22 or later. You don't need an AWS account: external systems sit behind small interfaces, with in-memory implementations for tests.

**E5 is Python, not part of `npm test`.** It needs Python 3.11+ and PostgreSQL 16 binaries; see [`e5-approval-demo/README.md`](e5-approval-demo/README.md#run-it) (`python scripts/db.py up`, then `python -m pytest -q`).
