# E1: run coding-agent tasks one after another, with dependencies

```bash
npm install          # from the repo root
npm test             # 63 tests, no AWS account needed
npm run demo -w e1-task-dependencies   # watch a plan run, step by step
```

## 1. The question

Task B ("add an API endpoint that uses the new column") needs task A ("add the column") to finish first, and B must start from A's work. ABCA does this today only for Linear and Jira sub-issues. We want it for **any** task. The brief asks four things:

1. How is a dependency captured?
2. What does "A is finished" mean?
3. What happens if A fails, is abandoned, or two tasks depend on each other?
4. How do we avoid starting B twice?

## 2. The decision

ABCA already has the right engine: a graph table, an event-driven reconciler, a conditional claim, and a sweep. What's missing is an entry point for callers without a ticket. This module implements the same engine standalone and adds that entry point, a plan API. It also closes four gaps I found in ABCA's version.

| Question | Decision | Why |
|---|---|---|
| Where is the dependency stored? | **A separate plan table**: one plan record plus one row per task. Not on the task record, not in the ticket. | Works for any source, not only ticketed ones. "Who waits on A?" is one lookup, not a scan. Cycles are checked once, at submit. Plan-level status has a home. |
| What is "finished"? | **A per-plan setting, `finish_on`**: `pr_green` (the default, as in ABCA) or `merged`. | It decides where B starts. `pr_green`: B stacks on A's branch, which is fast but can build on code a reviewer later rejects. `merged`: B starts from `main` after a human merges A, which is slower but builds on reviewed code. Use it for schema changes. |
| A missing build result | **Not a pass.** | ABCA's `build_passed !== false` lets `undefined` through. |
| A fails | **Every dependent, direct and indirect, becomes `skipped`, never started.** A human retries. | Building on broken code wastes agent cost and review time. A content-policy or not-onboarded failure would fail again on every automatic retry. |
| A is abandoned | **PR closed unmerged → A `failed`, dependents skipped**, even if A is still running (it fails at once; its own late "finished" event is ignored). If dependents had already started (under `pr_green`), they are listed as a warning on the plan. | ABCA ignores `pull_request` events for plans, so an abandoned PR is invisible there. |
| A human merges A's PR before A reports back | **A merge counts as finished**, even with a red or missing build: a human accepted the code. The build problem is kept as a plan warning. | In `merged` mode the merge *is* the definition of finished; the scheduler should not overrule a human. |
| PR events and task events arrive in any order | **Record the PR fact on the row whatever its status (`prState`), and decide from all recorded facts.** Each decision's write is conditional on the facts it read, so an event landing in between forces a re-decision. | They come from two independent sources (GitHub webhooks and the task stream). The first version assumed "task finishes, then PR closes" and dropped events that broke that order. |
| A and B depend on each other | **Rejected at submit**, with the cycle in the message and a suggestion to move the shared part into a third task. | A cycle can never start. Rejecting it costs nothing; finding it later means a stuck plan. |
| Never start B twice | **Three guards**: (1) a conditional verdict write drops duplicate events; (2) a **conditional claim** `blocked\|ready → releasing` lets exactly one caller create the task; (3) the launcher's idempotency key covers a crash between claim and create. | My Update 1 finding F1 showed ABCA's idempotency-key check is not atomic, so the claim must be the main guard. |
| Continue or restart B | **A retry continues on the existing PR if there is one** (ABCA's `pr-iteration-v1`), and starts fresh if there is none or the PR was closed. | ABCA's epic retry always starts a new task on a new branch, even when a PR exists. |

## 3. Where it plugs in (files and interfaces)

```
 submitPlan ──► validateGraph ──► createPlanIfAbsent ──► releaseUnblocked (roots)
                                                              │
 task_finished / pr_closed ──► handleEvent ──► verdict ──────┤  releaseTask:
                                (reconciler)   skip / release │   1 claim  (updateIf)
 every N min ──► sweep ──────────────────────────────────────┘   2 create | continueOnPr
                                                                  3 settle (updateIf)
```

| File | Responsibility | ABCA file it stands in for |
|---|---|---|
| [`src/types.ts`](src/types.ts) | Plan record, task row, statuses, events | `cdk/src/handlers/shared/orchestration-store.ts` (`OrchestrationChildRow`, `ChildStatus`) |
| [`src/graph.ts`](src/graph.ts) | Cycle, self-dependency, missing-dependency and duplicate checks; topological layers | `shared/orchestration-dag.ts` (`validateDag`) |
| [`src/store.ts`](src/store.ts) | `PlanStore` interface; `updateIf` = an atomic conditional write | The `OrchestrationTable` (`constructs/orchestration-table.ts`) |
| [`src/finish-rule.ts`](src/finish-rule.ts) | **One** definition of "finished" | Replaces three copies: `orchestration-reconcile.ts:84`, `orchestration-reconciler.ts:1195`, `reconcile-stranded-orchestrations.ts:107` |
| [`src/base-branch.ts`](src/base-branch.ts) | Where a dependent starts | `shared/orchestration-base-branch.ts` (`selectBaseBranch`) |
| [`src/release.ts`](src/release.ts) | Claim → create/continue → settle; skip dependents | `shared/orchestration-release.ts` (`releaseChild`) |
| [`src/reconciler.ts`](src/reconciler.ts) | Handles `task_finished` and `pr_closed` events | `handlers/orchestration-reconciler.ts` (TaskTable stream consumer) |
| [`src/sweep.ts`](src/sweep.ts) | Backstop: lost events, stuck claims, missed releases | `handlers/reconcile-stranded-orchestrations.ts` |
| [`src/plan-api.ts`](src/plan-api.ts), [`src/request.ts`](src/request.ts) | `POST/GET/DELETE /v1/plans`, `POST .../retry` | **New.** ABCA's `declarativeGraphSource` was built for this and has no caller |
| [`src/ports.ts`](src/ports.ts) | `TaskLauncher`, `TaskStatusReader`, `Clock` | `createTaskCore`, a TaskTable `GetItem`, the system clock |
| [`src/fakes.ts`](src/fakes.ts) | In-memory launcher, clock and task-status table for tests and the demo | |

**To plug this into ABCA** you would write one adapter per port (`TaskLauncher` → `createTaskCore`; `continueOnPr` → `createTaskCore` with `workflow_ref: coding/pr-iteration-v1`), a DynamoDB `PlanStore` whose `updateIf` is an `UpdateItem` with `ConditionExpression: #status IN (...)`, two Lambda handlers next to `create-task.ts`, and routes in `constructs/task-api.ts`. The scheduling logic would not change.

## 4. Data and API shapes

**Plan record** (ABCA: the orchestration meta row): `planId, ownerId, repo, finishOn, title?, description?, fingerprint, cancelled, createdAt`.

**Task row** (ABCA: `OrchestrationChildRow`): `planId, key, description, dependsOn, status, attempt, taskId?, branchName?, prNumber?, prState?, baseBranch?, mergeBranches?, failureReason?, warning?, claimedAt?, updatedAt`.

`prState` is `closed` or `merged`: the last thing GitHub said about the PR, stored in any status. `updateIf` takes an optional `{ prState }` condition (DynamoDB: `AND pr_state = :p` or `attribute_not_exists(pr_state)`), so a decision made from a PR state is only written if that state has not changed.

New compared with ABCA: `finishOn`, `attempt`, `prNumber`, `prState`, `warning`, `fingerprint`, and the `awaiting_merge` status. All are optional or defaulted, so existing rows would read as `pr_green` / attempt 0 and behave as today.

```
blocked ──(all deps succeeded)──► ready ──claim──► releasing ──► released ──► succeeded
   │                                                   │                 ├──► awaiting_merge ──merge──► succeeded
   └──(a dependency failed)──► skipped                 └─► failed        └──► failed
```

```http
POST /v1/plans                    Idempotency-Key: <optional>
{ "repo": "org/orders-service", "finish_on": "merged", "title": "Discount support",
  "tasks": [ { "key": "add-column",   "description": "Add discount_pct column" },
             { "key": "add-endpoint", "description": "Add GET /orders/{id}/discount", "depends_on": ["add-column"] } ] }

201  new plan, roots started
200  Idempotent-Replay: true          same key, same plan (order of tasks does not matter)
409  IDEMPOTENCY_KEY_REUSED           same key, different plan: the running plan is NOT changed
400  INVALID_PLAN                     "dependency cycle: a → b → a ..."; nothing stored or started
400  VALIDATION_ERROR                 bad shape; at most 20 tasks, keys [a-z0-9-]{1,40}

GET    /v1/plans/{plan_id}                       status (derived from rows, never stored), counts, tasks, warnings
POST   /v1/plans/{plan_id}/tasks/{key}/retry     failed task only; continues on its PR if it has one
DELETE /v1/plans/{plan_id}                       waiting tasks → skipped; running ones are left to the task layer
```

Another user's plan returns `404`, not `403`, so its existence is not revealed.

## 5. Tests

79 tests in [`test/`](test/). Each test name states what it proves.

| File | What it covers |
|---|---|
| `graph.test.ts` | Chain and diamond layers; A↔B cycle rejected **with the path in the message**; a longer hidden cycle; self-dependency; missing dependency; duplicate key |
| `rules.test.ts` | "Finished" for `pr_green` and `merged`; FAILED/CANCELLED/TIMED_OUT; red build; **missing build result is not a pass**; no PR; base-branch selection, including **a predecessor with no branch is an error**; **a closed PR fails and a merged PR succeeds, whatever the task reported** |
| `plan-api.test.ts` | Only roots start; shared context reaches every task; **a cycle stores and starts nothing**; shape errors; **replay vs reused key (409, plan unchanged)**; same key from two users; owner-only reads; status derivation; cancel |
| `release-race.test.ts` | **20 concurrent deliveries → B starts once**; **20 concurrent releasers → 1 wins, 19 lose the claim** (with the launcher's idempotency switched off); the naive check-then-start design starting B many times, for contrast |
| `reconciler.test.ts` | Stacking on A's branch; `merged` waits for the merge, then starts from `main`; **PR closed unmerged → dependents skipped**; **PR closed after B started → B flagged**; **diamond: D starts once when B and C finish together**; duplicate event ignored, **including two copies delivered at the same moment (50 interleavings)** |
| `failure-retry.test.ts` | A fails → B, C skipped; diamond keeps the healthy branch going; permanent vs transient launch errors; **retry continues on the PR**; no PR → fresh start with a new key; closed PR → fresh start; **a dependent waiting on another failed task stays skipped**; late event from an old attempt ignored |
| `pr-events-any-order.test.ts` | **PR closed while A runs → A fails at once, B never starts**; both event orders give the same result; duplicate close ignored; **PR merged while A runs → A succeeds when it finishes, even with a red or missing build (warning kept)**; **50 interleavings of "merged" and "finished"**; retry after a close starts fresh, **including a close that lands while the retry waits to launch** |
| `sweep.test.ts` | Lost event recovered; running task left alone; **stuck claim rolled back after the timeout and released once**; transient failure retried; sweep and reconciler racing → one start |

**Mutation check.** I broke each guarantee on purpose and confirmed that tests fail, then restored the code:

| What was broken | Tests that fail |
|---|---|
| Claim allowed from any status (guard 2) | "guard 2: 20 concurrent releasers", "diamond: … D starts exactly once" |
| Verdict write allowed twice (guard 1) | "the same event delivered twice AT THE SAME TIME (50 interleavings)" |
| Launcher key made unique per call (guard 3) | "crash between claim and settle … released again, once", "a failed task with NO PR starts fresh with a new idempotency key" |
| The finish write ignores the PR state it read | "50 interleavings of \"merged\" and \"finished\"" |
| The finish verdict ignores recorded PR facts | 4 tests, including "PR merged while A runs" and the interleaving test |
| A PR fact is not recorded when it changes no status | 6 tests, including "retry starts a FRESH task" |
| PR closed while running is not acted on | "A fails at once and B is skipped" |
| Retry continues on a closed PR | "PR closed while a retry is WAITING to launch" |
| A fresh launch keeps the old attempt's PR facts | "PR closed while a retry is WAITING to launch" |
| A human merge does not override a red build | 3 tests, including the unit test for `applyPullRequestState` |

This check found two weak tests, and both were fixed:
- The first diamond test passed because of the idempotency key, not the claim. It now switches the key off, so it exercises the claim on its own.
- The PR-events fix added an early status read that stops duplicates arriving one after another. That left guard 1's conditional write untested, because only *simultaneous* duplicates reach it. A test now delivers the same event twice at the same moment, in 50 interleavings.

## 6. What can go wrong

| Risk | What the design does | Still open |
|---|---|---|
| `pr_green` stacks B on code a reviewer later rejects | B's PR is reviewed too; a PR closed unmerged skips the rest and flags anything already running; `merged` mode avoids it | Running dependents are flagged, not stopped. Stopping them is the task layer's job (ABCA `DELETE /v1/tasks/{id}`) |
| A reviewer pushes a fix to A's branch after B started | Not detected (ABCA neither) | Needs a GitHub `push` listener plus a re-stack task (ABCA has re-stack, but only from a Linear comment) |
| Crash between claim and create | The sweep rolls back claims older than the timeout; the same idempotency key returns the task that was already created | Relies on the launcher really being idempotent, and ABCA's isn't fully (F1). Fixing F1 is the real fix |
| A PR event arrives while its task is still running | Recorded on the row in any status; a close fails the task at once; a merge makes it succeed when it reports back. Both orders give the same result, tested in 50 interleavings | A close that lands between `release` reading the row and claiming it lets one continued run start on the closed PR. That run is judged failed when it finishes: wasted compute, not a wrong result |
| A's agent keeps working after its PR is closed | Its result is ignored: the row has already failed | Stopping it needs a `cancel` on the launcher port (ABCA `DELETE /v1/tasks/{id}`) |
| A lost PR webhook | Not recovered: the sweep reads task status, not PR status. A lost "merged" leaves A in `awaiting_merge` | Needs a `PullRequestReader` port so the sweep can ask GitHub for the state of PRs it is waiting on |
| A PR reopened after being closed | Not handled: A stays failed | The user retries A, which starts fresh |
| Lost events | The sweep re-derives state from the task table | The sweep reads every active plan: fine for hundreds, needs an index on status for many thousands |
| Wide plans | At most 20 tasks per plan; each task still passes ABCA's admission and budget checks | No plan-level budget; a wide plan can sit in ABCA's queue and hit its 24-hour limit |
| Merge conflicts in a diamond | The merge list goes to the agent, as in ABCA | The agent can resolve a conflict badly with a green build; that's for the reviewer to catch |
| In-memory store vs DynamoDB | `updateIf` documents the exact `ConditionExpression`; JavaScript runs one caller at a time between `await`s, which gives the same atomicity | A DynamoDB adapter, with tests against DynamoDB Local, is the next step |

**Not built, on purpose:** re-stacking B when A changes, the DynamoDB adapter, a CLI command, multi-repo plans (that's E3), and a plan-level budget.

## 7. Mapping to ABCA (commit `681770d5`)

What ABCA already does, which this keeps:
- The graph table and the child lifecycle (`orchestration-store.ts:53-64`).
- Validation before seeding (`orchestration-discovery.ts:124`).
- Claim before create (`orchestration-release.ts:451-463`; the reason is in the comment at `:434-450`).
- Transitive skip on failure (`orchestration-reconcile.ts:96-100`).
- Fresh re-read for fan-in (`orchestration-reconciler.ts:876-905`).
- The stranded sweep.
- Shared context in each child's description (`orchestration-release.ts:306`).
- Deterministic vs transient create failures (`:588-601`).

Where this deliberately differs:

| ABCA today | Here | Evidence in ABCA |
|---|---|---|
| Only Linear and Jira can create a graph | Any caller, through the plan API | `declarativeGraphSource` has no caller in `src/` |
| Missing `build_passed` counts as success | Counts as not finished | `orchestration-reconcile.ts:84-86`, comment at `:47-53` |
| The success rule is written three times | One `judgeTaskFinished` | `:84`, `orchestration-reconciler.ts:1195`, `reconcile-stranded-orchestrations.ts:107` |
| PR events are invisible for plans | A close fails the task (even mid-run), skips the rest, flags what already started; a merge is recorded in any status |  `github-webhook.ts:59-61`; `shared/pr-outcome.ts:350-355` |
| Only "PR open + build" means finished | `finish_on: pr_green \| merged` | n/a |
| Epic retry always starts a new task on a new branch | Retry continues on the PR when one exists | `computeEpicRetryPlan` (`orchestration-reconcile.ts:301-370`); `generateBranchName` (`shared/gateway.ts:91-97`) |
| A predecessor with no branch is silently dropped | An error | `orchestration-base-branch.ts:79-82` |
| A second seed of the same id **extends** the graph | Same key + different plan → 409 | `orchestration-discovery.ts:193-217` |

## 8. What I verified myself

<!-- Fill in before sending: only what you opened or ran yourself. -->
