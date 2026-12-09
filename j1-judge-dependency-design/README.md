# J1: judge the AI's dependency design

```bash
npm install                                   # from the repo root
npm test -w j1-judge-dependency-design        # 31 tests, no AWS account needed
npm run report -w j1-judge-dependency-design  # the results table in §5, regenerated
```

## 1. The question

For E1 ("run tasks one after another, with dependencies"), an AI tool proposed:

> "Add a `depends_on` list to each task. Run a scheduled function every minute that scans all tasks and starts any whose dependencies are COMPLETED."

The brief asks:
- What is right and what is risky? Think about scale, two scans starting the same task, and what COMPLETED means (PR open is not merged, and merged is not accepted).
- Write the three tests you would ask for before trusting it.
- What would you change and what would you keep?

Instead of only arguing, this folder **implements the proposal literally** ([`src/naive-scheduler.ts`](src/naive-scheduler.ts)), writes the three tests once, and runs them against both the proposal and our E1 ([`../e1-task-dependencies/`](../e1-task-dependencies/)).

## 2. The decision

**Verdict: keep the data model and the scan, but not as the whole system.** The proposal is a good *backstop* presented as the *engine*. It fails all three tests (§5).

### 2.1 What's right

- **Dependencies stored as data.** A `depends_on` list is simple, readable, and diffable. E1 does the same.
- **A periodic scan is a good safety net.** It doesn't depend on any single event arriving: if an event is lost, the next scan still finds the work. ABCA has exactly this as a backstop (`reconcile-stranded-orchestrations.ts`), and so does E1 (`sweep.ts`).
- **It is idempotent in spirit.** Re-running a scan is *meant* to be harmless. It just isn't, yet (Risk 1).

The problem is that the safety net was made the whole system.

### 2.2 What's risky

**Risk 1: two scans can start the same task.** This is the big one. The scan is *check, then act*: "is B waiting and is A COMPLETED? Then start B." Nothing stops two scans from passing the check before either one acts:

```
12:00:00  scan #1 reads B: PENDING, A COMPLETED   → decides to start B
12:00:59  scan #1 still running (big table, slow)
12:01:00  scan #2 reads B: still PENDING           → decides to start B
12:01:01  scan #1 starts B   → agent #1, branch #1, PR #1
12:01:02  scan #2 starts B   → agent #2, branch #2, PR #2   ← double start
```

Overlap is normal, not exotic:
- a scan takes longer than a minute;
- the scheduler fires twice (EventBridge, cron and most queues promise *at least once*);
- you run two copies of the job for availability.

The cost is twice the compute, two competing PRs for the same change, and reviewer confusion. Measured: **20 concurrent scans start B 20 times; even 2 overlapping scans start it twice.**

ABCA learned this the hard way. The comment at `orchestration-release.ts:434-450` explains why its earlier create-then-claim design started children twice. An idempotency key on the launch would only help if the key check were atomic, and in ABCA it isn't (Update 1, finding F1). The fix is an **atomic claim**: one conditional write, `waiting → starting`, that exactly one scan can win.

**Risk 2: COMPLETED isn't "finished".** COMPLETED means *the agent process exited without crashing*. Here is what it hides:

| A's real state | Status says | Should B start? |
|---|---|---|
| Agent exited, build failed | COMPLETED | No |
| Agent exited, no build result reported | COMPLETED | No. ABCA lets this through with `build_passed !== false` |
| Agent exited without opening a PR | COMPLETED | No: there is nothing to build on |
| PR open, CI green, not reviewed | COMPLETED | Only if you accept stacking B on unreviewed code |
| PR closed without merging | still COMPLETED | No: A was abandoned, so B builds on dead code |
| PR merged, then reverted or broke prod | still COMPLETED | No, and **no status shows it** |

So **PR open ≠ merged ≠ accepted**. "Finished" has to be an explicit, per-plan rule. In E1 that rule is `finish_on: pr_green | merged`. The rule also decides **where B starts**, which the proposal never says:
- `pr_green` → B starts on **A's branch** (a stack);
- `merged` → B starts from **main**, after A's PR merges.

If B starts from `main` while A's PR is unmerged, B cannot see A's code. That's the naive design's behaviour (measured in test 2d).

"Accepted" (merged *and* not reverted, not breaking prod) is beyond what any scheduler sees. The honest answer is to name the rule (`merged`) and accept that a later revert needs a human, rather than pretend COMPLETED covers it.

**Risk 3: failure is silent.**
- If A fails, it never becomes COMPLETED, so B waits forever and nobody is told.
- A cycle (A needs B, B needs A) also waits forever, silently.
- A typo in `depends_on` waits forever too.

The design has no "give up" state and no plan-level status to look at. It needs:
- **failure propagation:** A fails → its dependents become `skipped`, with a reason the user can see;
- **validation at submit:** cycles and missing dependencies are rejected before anything runs.

**Risk 4: scale and latency.**
- "Scans all tasks" reads every task ever created, once a minute, forever. Cost and run time grow with **history**, not with active work. Measured: 100 → 1,000 → 10,000 historical tasks means 102 → 1,002 → 10,002 rows read *per scan*.
- Slower scans overlap more, which makes Risk 1 more likely. The risks compound.
- B waits up to 60 s after A finishes, for no reason.
- **Fix:** react to the "task finished" event as the main trigger (ABCA: the TaskTable stream into `orchestration-reconciler.ts`), and keep the scan as a backstop that reads **active plans only**. E1's sweep reads 4 rows with 1,000 finished plans in history.

### 2.3 Keep and change, after the results in §5

| Keep | Change |
|---|---|
| `depends_on` as data | Store it as a **validated graph**: cycles and missing dependencies rejected at submit (fails 3b, 3c today) |
| A periodic scan | Make it the **backstop**. The main trigger is the "task finished" event (Risk 4) |
| Re-running the scan is harmless | Make that true: an **atomic claim** `waiting → starting` plus an idempotency key, so a task starts exactly once (fails 1 today) |
| | Replace "COMPLETED" with an **explicit finish rule** (`pr_green` / `merged`) that checks the build and the PR, and decides B's starting branch (fails 2a–2d today) |
| | **Propagate failure**: skip dependents with a reason, give the plan a status, allow a retry that continues on A's open PR (fails 3a today) |
| | **Listen to PR events** (closed / merged), from GitHub, whatever state A is in |
| | Scan **active plans only**, not all tasks |

What I would **not** add: locks or a single-leader scheduler. A conditional write gives exactly-once without either, and survives a crashed scanner.

## 3. Where it plugs in (files and interfaces)

| File | What it is |
|---|---|
| [`src/naive-scheduler.ts`](src/naive-scheduler.ts) | The AI's design, literally. Where the proposal is silent, a `SILENT:` comment says which reading was taken, and the generous one was always chosen (e.g. it passes the task id as an idempotency key, which the proposal never mentions). |
| [`src/harness.ts`](src/harness.ts) | One interface, `SchedulerUnderTest`, with two adapters: `naiveScheduler()` and `e1Scheduler()`. Both share E1's `FakeLauncher`, so agent starts are counted the same way. |
| [`src/scenarios.ts`](src/scenarios.ts) | The three tests, each written once as a scenario that returns what it **observed**. |
| [`test/three-tests.test.ts`](test/three-tests.test.ts) | Asserts correct behaviour on both designs; known failures are `test.failing` (see §5). Also pins the naive failures to numbers. |
| [`test/scale.test.ts`](test/scale.test.ts) | Rows read per scan as history grows, and B's start latency. |
| [`demo/report.ts`](demo/report.ts) | Prints the §5 table from the same scenarios. |

E1 is imported from `../e1-task-dependencies/src`, unchanged.

## 4. Data and API shapes

```ts
interface SchedulerUnderTest {
  submit(tasks: { key: string; dependsOn?: string[] }[]): Promise<{ accepted: true } | { accepted: false; reason: string }>;
  taskEnds(key: string, outcome: { status: 'COMPLETED' | 'FAILED' | …; buildPassed?: boolean; openedPr?: boolean }): Promise<void>;
  prClosed(key: string, merged: boolean): Promise<void>;
  scan(): Promise<void>;                     // naive: scanOnce   E1: sweep (its backstop)
  stateOf(key: string): Promise<{ status: string; reason?: string }>;
  branchOf(key: string): Promise<string | undefined>;
  planState(): Promise<'running' | 'succeeded' | 'failed'>;
}
```

**Same world for both.** `taskEnds` only writes the result to the task table. No event is delivered, so each design can only notice through its **scan**. That compares the proposal with E1's *scan*, like for like. E1's event path is faster still, and is tested in `e1-task-dependencies/`.

## 5. Tests

### The three tests

| Test | What to ask for | Why |
|---|---|---|
| **1. Exactly once under concurrency** | A finishes; 20 scans run at once → B is started **exactly once**. With a launcher that does *not* de-duplicate, so the scheduler itself must guarantee it. | Overlapping scans are routine (Risk 1) |
| **2. COMPLETED is not "finished"** | A is COMPLETED but (a) its build is red, (b) it has no build result, (c) its PR was closed unmerged → B **never starts** and says why. (d) A is green with an open PR → B starts from **A's branch**, not `main`. | Risk 2 |
| **3. Failure does not hang** | (a) A FAILED → after **one** scan B is `skipped` with a reason and the plan reports `failed`. (b) A↔B cycle and (c) a `depends_on` typo → **rejected at submit**. | Risk 3 |

### Results

Generated by `npm run report`:

| # | Scenario | Correct behaviour | AI design (naive) | E1 |
|---|---|---|---|---|
| 1 | A done; 20 scans at once | B started once | ❌ B started 20× | ✅ B started 1× |
| 2a | A COMPLETED, build red | B never starts | ❌ B started (RUNNING) | ✅ B skipped |
| 2b | A COMPLETED, no build result | B never starts | ❌ B started (RUNNING) | ✅ B skipped |
| 2c | A COMPLETED, PR closed unmerged | B never starts | ❌ B started (RUNNING) | ✅ B skipped (since #4) |
| 2d | A green, PR open → where B starts | A's branch | ❌ `main` (no A code) | ✅ A's branch |
| 3a | A FAILED; one scan | B skipped + reason; plan failed | ❌ B PENDING; plan "running" after 100 scans | ✅ B skipped; plan failed |
| 3b | A ↔ B cycle | rejected at submit | ❌ accepted; "running" forever | ✅ rejected |
| 3c | depends_on typo | rejected at submit | ❌ accepted; "running" forever | ✅ rejected |

**The AI design fails all three tests (8 of 8 cases).** E1 passes 8 of 8, after a fix these tests forced (below).

**These tests found a real hole in E1, and it is now fixed.** On first run, E1 failed 2c. If GitHub's "PR closed" event arrived while A's row was still `released` (the agent had finished, but the scheduler hadn't processed it yet), E1 ignored the event. The next scan then counted A as green and started B on rejected code. The same test caught our own design, which is the point of asking for it.

[PR #4](https://github.com/nityameh/physarum-takehome/pull/4) fixed it: PR events are now recorded whatever state the task is in. When #4 was merged into this branch, the `test.failing` for 2c went red, because the failure had stopped happening. That was the proof of the fix. 2c then moved from `KNOWN_FAILURES` to a normal test, plus a regression test that pins the fixed outcome (A `failed`, B `skipped` with a reason).

### How the failing cases are recorded

Each assertion in `three-tests.test.ts` states **correct** behaviour. A case listed in `KNOWN_FAILURES` runs as `test.failing`, which passes only if the assertion fails. So:
- CI is green, and still proves every listed failure happens;
- if someone fixes a listed failure, its `test.failing` goes red until the list is updated, so the list cannot go stale.

I checked this by emptying `KNOWN_FAILURES`: exactly the 8 listed cases fail, each for the expected reason (`Expected: 1, Received: 20`; `Expected: "bgagent/task-001/work", Received: "main"`; `Expected: "skipped", Received: "PENDING"`; …).

### Measured, beyond pass/fail

| Observation | Naive | E1 |
|---|---|---|
| 2 overlapping scans | B started 2× | 1× |
| Launcher with an **atomic** idempotency key | 1× (rescued by the launcher; ABCA's check is not atomic) | 1× |
| Rows read per scan, 100 / 1,000 / 10,000 finished tasks in history | 102 / 1,002 / 10,002 | 4 (active plan only) |
| Scans before B starts, after A finishes | 1 (up to 60 s) | 0 (the event starts it) |

## 6. What can go wrong (limits of this comparison)

| Limit | Why it is acceptable here |
|---|---|
| The in-memory stores are atomic because JavaScript runs one caller at a time between `await`s | E1 documents the matching DynamoDB `ConditionExpression`. The naive table has no condition at all, so a real database would not save it. |
| E1 is judged through its **sweep**, not its event path | That's deliberate: the proposal is a scan, so scan is compared with scan. The event path has its own race tests in E1. |
| E1's "active plans only" assumes an index on active plans | The in-memory `listActivePlanIds` walks a map. In DynamoDB it would be a sparse index; that is stated in `scale.test.ts`, not hidden. |
| "Merged, then reverted" is not tested | No scheduler can see it from task or PR status. It needs a human or a deploy signal (§2.2). |
| The naive design is a reading of one sentence | Every open choice took the generous reading and is marked `SILENT:` in the code. |

## 7. Mapping to ABCA (commit `681770d5`)

| Point in the critique | ABCA |
|---|---|
| Scan as backstop, not engine | Event-driven `orchestration-reconciler.ts` (TaskTable stream) is the engine; `reconcile-stranded-orchestrations.ts` is the backstop |
| Atomic claim before launch | `orchestration-release.ts:451-463`; the comment at `:434-450` records the double start that created it |
| Idempotency key alone is not enough | Update 1, finding F1: the key check is not atomic |
| COMPLETED with no build result counts as success | `orchestration-reconcile.ts:84-86` (`build_passed !== false`) |
| PR closed unmerged is invisible | `github-webhook.ts:59-61` acks and ignores `pull_request` events |
| Where B starts | `orchestration-base-branch.ts` (`selectBaseBranch`): stack on the predecessor's branch |

## 8. What I verified myself

<!-- Fill in before sending: only what you opened or ran yourself. -->
