# ABCA — End-to-End Engineering Walkthrough (U1)

**Repository:** ABCA
**Commit:** `681770d5` (`main`, 9 Dec 2026)
**Agent platform commit:** `d94cc2fe`

Paths are relative to the repo root; `file:N` means line N.

## 1. Request intake and execution flow

A coding task enters through the CLI command `cli/src/commands/submit.ts`, which sends an authenticated `POST /tasks` request using a Cognito JWT.

The API Gateway request is handled by `cdk/src/handlers/create-task.ts`. This handler authenticates the user, parses the request, extracts the idempotency key and delegates to the shared `createTaskCore()` function.

Other integrations (Slack, Linear, Jira and webhooks) reuse the same core.

### Checks before compute allocation

Implemented primarily in `cdk/src/handlers/shared/create-task-core.ts`:

1. Resolve the workflow (`coding/new-task-v1`) (`:155`).
2. Verify the repository format (`owner/repo`) and that the repository is onboarded with a Blueprint (`:204`); otherwise 422.
3. Validate description length, maximum turns (1–500) and task budget ($0.01–$100).
4. Check idempotency and replay an existing task when appropriate (`:405`). See Finding F1 for the concurrent case.
5. Enforce monthly user and team budgets through `shared/budgets.ts` (`:464`). The check fails closed.
6. Screen the task description using Amazon Bedrock Guardrails (`:523`). This also fails closed.

These intake checks are about spend and validity. Concurrency is a separate control: the 3-tasks-per-user limit is not checked at intake but later, by the orchestrator's admission step (below). A task that passes the budget check can still wait in `QUEUED`.

After validation, the task is conditionally written to DynamoDB with `SUBMITTED` status (`attribute_not_exists(task_id)`, `:831`). The orchestrator is invoked asynchronously using `InvocationType: 'Event'` (`:882`), and the API returns HTTP 201 without waiting for execution.

### Orchestration stages

The orchestration entry point is `cdk/src/handlers/orchestrate-task.ts`, which runs as a Lambda Durable Function.

| Stage | Owning file | Responsibility |
|---|---|---|
| Load task and Blueprint | `cdk/src/handlers/orchestrate-task.ts:88, 99` | Retrieve task and repository configuration |
| Admission control | `cdk/src/handlers/shared/orchestrator.ts:191` | Enforce concurrency; queue if capacity is unavailable |
| Pre-flight | `cdk/src/handlers/shared/preflight.ts` (called at `orchestrate-task.ts:156`) | Verify GitHub reachability and repository access |
| Context hydration | `cdk/src/handlers/shared/orchestrator.ts:577` (`hydrateAndTransition`, called at `orchestrate-task.ts:191`) | Prepare issue data, memory and prompt |
| Compute allocation | `cdk/src/handlers/shared/compute-strategy.ts` (called at `orchestrate-task.ts:203`) | Start AgentCore, ECS or Lambda MicroVM |
| Agent execution | `agent/src/pipeline.py` | Execute the coding workflow |
| Monitoring | `cdk/src/handlers/orchestrate-task.ts:469` | Poll DynamoDB task status |
| Finalization | `cdk/src/handlers/orchestrate-task.ts:562` | Determine outcome and release concurrency |

Admission control allows three concurrent tasks per user (`orchestrator.ts:49`, atomic conditional increment at `:196-197`). Excess tasks enter `QUEUED`, with a 24-hour queue-age limit.

The first expensive compute allocation happens during `start-session`, after pre-flight and context hydration.

### Agent execution

The agent entry point is `agent/src/pipeline.py`, function `run_task()`.

Its workflow is defined in `agent/workflows/coding/new-task-v1.yaml`:

1. `clone_repo`
2. `hydrate_context`
3. `run_agent`
4. `verify_build`
5. `ensure_pr`

The agent subsequently writes memory and its terminal task status.

`verify_build` is a regression-oriented gate, not a guarantee of complete functional correctness.

`ensure_pr` (strategy `create`) opens a PR only if none exists; otherwise it pushes the new commits. A re-run does not open a duplicate PR (`agent/src/post_hooks.py`).

## 2. State management and crash recovery

DynamoDB TaskTable is the single source of truth for task state.

Related storage:

- `TaskTable`: Task data and current status.
- `TaskEvents`: Best-effort audit stream.
- `UserConcurrency`: Active task count per user.

The 11 task states and permitted transitions are defined in `cdk/src/constructs/task-status.ts`.

The agent and orchestrator communicate through DynamoDB rather than direct callbacks:

- `agent/src/task_state.py` writes status and heartbeat.
- `cdk/src/handlers/shared/orchestrator.ts` reads task state using DynamoDB `GetCommand` (`:964`).

### Who writes each status

Every status write is conditional on the current status.

| Status | Writer |
|---|---|
| `SUBMITTED` | Intake Lambda (`create-task-core.ts:831`) |
| `QUEUED`, `HYDRATING` | Orchestrator |
| `RUNNING` | Both the orchestrator (`orchestrate-task.ts:268`) and the agent (`pipeline.py:1193`); the agent treats a lost race as a skip |
| `COMPLETED` / `FAILED` (normal run) | The agent (`pipeline.py:1943`); `finalizeTask` only cleans up (releases the slot, sets the TTL) |
| `FAILED` / `TIMED_OUT` (dead agent, start failure, timeout) | Orchestrator; stuck tasks by the stranded-task reconciler |
| `FINALIZING` | Defined and handled defensively (cancel, reconcilers, poll guards, e.g. `orchestrator.ts:1107`), but I found no production code that writes it, so the transition appears unreachable in current code |

### Failure recovery

| Failure | Recovery mechanism | Implementation |
|---|---|---|
| Agent crashes (AgentCore, Lambda MicroVM) | Heartbeat becomes stale; task fails and slot is released | `agent/src/task_state.py`, `cdk/src/handlers/shared/agent-heartbeat.ts` |
| Agent crashes (ECS) | Heartbeat is ignored; the orchestrator polls the ECS container status and fails the task if the container died | `cdk/src/handlers/shared/orchestrator.ts:126-132`, `cdk/src/handlers/orchestrate-task.ts:486-499` |
| Orchestrator crashes | Durable execution resumes from checkpoint | `cdk/src/handlers/orchestrate-task.ts` |
| Async invocation is lost | Stranded task reconciled every 5 minutes (fails tasks stuck for more than 1200s) | `cdk/src/handlers/reconcile-stranded-tasks.ts` |
| Concurrency counter becomes inconsistent | Active tasks recounted every 15 minutes | `cdk/src/handlers/reconcile-concurrency.ts` |
| Agent hangs | Eight-hour compute cap and approximately 8.5-hour polling window | Compute substrate and orchestrator |

Heartbeat thresholds are 120 seconds for grace and 240 seconds for staleness (`agent-heartbeat.ts:23-24`).

Conditional writes prevent heartbeat updates outside `RUNNING` (`task_state.py:99`) and prevent terminal states from being overwritten by another terminal writer (`task_state.py:340`).

An important limitation: if commits have already been pushed to GitHub, marking the task failed does not roll back those changes.

## 3. Limits and enforcement

| Restriction | Limit / policy | Enforcement |
|---|---|---|
| Monthly budget | User and team hard stop | `cdk/src/handlers/shared/budgets.ts` |
| Per-task budget | $0.01–$100 | Intake and `agent/src/runner.py:603` |
| Maximum turns | 1–500 | Intake and `agent/src/runner.py:600` |
| Concurrency | 3 tasks per user | `cdk/src/handlers/shared/orchestrator.ts:49` |
| Queue age | 24 hours | `cdk/src/handlers/reconcile-admission-queue.ts` |
| Tool permissions | Cedar hard deny and soft deny | `agent/src/policy.py`, `agent/src/hooks.py:551`, `agent/policies/*.cedar` |
| Session duration | 8 hours | Compute substrate and the orchestrator's poll window (≈8.5h → `TIMED_OUT`) |
| Network isolation | AgentVpc and DNS Firewall | `cdk/src/stacks/agent.ts:572`, `cdk/src/constructs/dns-firewall.ts` |

### Security qualifications

Two implementation details weaken the apparent security guarantees:

1. Cedar policies run inside the agent process, while the Agent SDK uses `bypassPermissions` (`runner.py:598`). Cedar therefore isn't an independent infrastructure security boundary.
2. DNS Firewall is configured with `observationMode: true` (`agent.ts:572`). Non-allowlisted egress is logged rather than blocked.

The external controls, including monthly budget limits, concurrency and compute-session duration, provide stronger enforcement boundaries.

## 4. Documentation discrepancies and engineering observations

| Area | Documentation | Actual implementation |
|---|---|---|
| Hydration ordering | ARCHITECTURE.md shows hydration before pre-flight | Code runs pre-flight first (`orchestrate-task.ts:156`, then `:191`) |
| Agent monitoring | ORCHESTRATOR.md describes `invoke_agent_runtime` polling | Orchestrator reads DynamoDB (`orchestrator.ts:964`) |
| State machine | ORCHESTRATOR.md shows `RUNNING → FINALIZING → terminal` | `FINALIZING` is handled but appears unreachable: no code path writes it |
| Network restrictions | DNS allowlist | Observation-only, not blocking |
| Tool policy | Cedar restrictions | In-process policy with SDK permission bypass |

**F1. Idempotency is not atomic (reproduced).** The idempotency check (`create-task-core.ts:405`) queries an eventually consistent GSI, and the task write (`:831`) is conditioned on a new `task_id`, not on the key. In a demo test, two concurrent submits with the same `Idempotency-Key` both returned 201, created two tasks and invoked the orchestrator twice. A sequential retry correctly returned 200 (replay). The existing test (`create-task.test.ts:210`) covers only the sequential case. Fix: conditionally write a separate idempotency-key item (`attribute_not_exists`) in the same `TransactWriteItems` as the task row.

Two additional findings:

- ADR-001's stacked PRs concern human contributions, not task dependencies.
- `DEFAULT_WORKFLOW_ID` differs between CDK and agent code.

## 5. Design assessment and remaining investigation

The architecture separates deterministic control-plane operations from expensive AI execution.

Its main strengths are:

- Rejecting invalid or over-budget requests before compute allocation.
- Durable, checkpointed orchestration.
- Database-mediated coordination between agent and orchestrator.
- Liveness detection: a heartbeat on AgentCore and Lambda MicroVM, and the container status on ECS.
- Scheduled reconciliation for stranded tasks and inconsistent concurrency state.

### Tests run

Run locally, without an AWS account:

- CDK suites for intake, orchestrator and reconcilers: 206/206 pass.
- Agent suites for task state, outcomes and Cedar rules: 526/526 pass.
- A demo running the real `task_state.py` against a fake DynamoDB (moto) confirmed the conditional writes. No existing test covers "heartbeat only while `RUNNING`".
- A demo test reproduced F1.

### Remaining investigation

1. IAM scope of the agent session role (`cdk/src/constructs/agent-session-role.ts`).

**Conclusion:** The platform is designed for asynchronous, long-running AI coding tasks with cost controls, concurrency management and recovery mechanisms. Its strongest design choices are separation of control and execution planes, durable orchestration and reconciliation. Its main areas of concern are the gap between intended and enforced security controls, and correctness under concurrent failures.

## What I verified myself

I opened and confirmed in the code:

- the thin handler
- the order of the intake checks and the fire-and-forget invoke
- the `context.step` order compared with ARCHITECTURE.md
- the concurrency cap and its conditional write
- the workflow YAML compared with `ensure_pr`
- the conditional writes and heartbeat thresholds
- `observationMode` in the stack
- the `GetCommand` in `pollTaskStatus`
- the Cedar hook location
- heartbeat liveness by compute type

Running the tests showed that one earlier claim was only partly true. I had written that a crashed agent is always caught by a stale heartbeat. A test name ("does not set sessionUnhealthy for ECS even when agent_heartbeat_at is present and stale") led me to `orchestrator.ts:126-132`. The heartbeat applies only to AgentCore and Lambda MicroVM; ECS uses the container status. I corrected the answer.

Where AI tools were wrong:

- Two wrong line numbers in a first draft.
- The heartbeat claim was too broad.

