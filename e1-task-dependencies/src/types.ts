/**
 * Data model for task plans: a set of coding tasks with dependencies.
 *
 * ABCA equivalent: the OrchestrationTable. One meta row per graph
 * (`PlanRecord`) plus one row per child task (`PlanTaskRow`).
 * See cdk/src/handlers/shared/orchestration-store.ts (`OrchestrationChildRow`,
 * `ChildStatus`) and cdk/src/constructs/orchestration-table.ts.
 */

/**
 * When does a task count as "finished" for its dependents?
 *
 * - `pr_green`: the agent's task COMPLETED, opened a PR, and the build passed.
 *   Dependents start right away, stacked on the predecessor's branch.
 *   This is ABCA's behaviour today.
 * - `merged`: additionally, a human merged the PR. Dependents start from the
 *   default branch, which now contains the predecessor's reviewed code.
 */
export type FinishOn = 'pr_green' | 'merged';

/**
 * Lifecycle of one task in a plan.
 *
 *   blocked ──(all deps succeeded)──► ready ──claim──► releasing ──► released
 *      │                                 │                 │            │
 *      └──(a dep failed)──► skipped ◄────┘                 │      task finished
 *                                                          ▼            ▼
 *                                   failed ◄──(permanent)──┘   succeeded | awaiting_merge | failed
 *
 * `releasing` is the CLAIM: exactly one caller can move a row into it, and only
 * that caller creates the task. `awaiting_merge` exists only with `finish_on: merged`.
 */
export type RowStatus =
  | 'blocked'
  | 'ready'
  | 'releasing'
  | 'released'
  | 'awaiting_merge'
  | 'succeeded'
  | 'failed'
  | 'skipped';

/** Rows in these states will not change again unless a human retries the plan. */
export const TERMINAL_ROW_STATUSES: ReadonlySet<RowStatus> = new Set<RowStatus>(['succeeded', 'failed', 'skipped']);

/** A row in one of these states may be claimed for release. */
export const RELEASABLE_ROW_STATUSES: readonly RowStatus[] = ['blocked', 'ready'];

/** The plan itself. ABCA: the orchestration meta row (`sub_issue_id = '#meta'`). */
export interface PlanRecord {
  readonly planId: string;
  /** Only the owner can read, retry or cancel the plan. */
  readonly ownerId: string;
  readonly repo: string;
  readonly finishOn: FinishOn;
  /** Shared context given to every task, so dependent tasks agree on contracts. */
  readonly title?: string;
  readonly description?: string;
  /** Canonical hash of the request. Tells a retry apart from a reused Idempotency-Key. */
  readonly fingerprint: string;
  readonly cancelled: boolean;
  readonly createdAt: string;
}

/** What GitHub last reported about a task's PR. One field, so it cannot contradict itself. */
export type PullRequestState = 'closed' | 'merged';

/** One task in a plan. ABCA: `OrchestrationChildRow`. */
export interface PlanTaskRow {
  readonly planId: string;
  /** Caller-chosen id, unique within the plan, e.g. `add-column`. */
  readonly key: string;
  readonly title?: string;
  readonly description: string;
  readonly dependsOn: readonly string[];
  readonly status: RowStatus;
  /** Bumped on every retry, so each attempt gets its own idempotency key. */
  readonly attempt: number;
  /** The coding task created for the current attempt (ABCA: `child_task_id`). */
  readonly taskId?: string;
  /** The task's working branch (ABCA: `child_branch_name`). */
  readonly branchName?: string;
  /** The task's pull request. A retry continues on it instead of starting over. */
  readonly prNumber?: number;
  /**
   * The last thing GitHub told us about the PR. Recorded WHATEVER the row's
   * status, because PR events and task events arrive in any order; every later
   * decision (the finish verdict, a retry) reads it. Undefined = no PR event yet.
   */
  readonly prState?: PullRequestState;
  /** Something a human should know about an otherwise normal outcome. */
  readonly warning?: string;
  readonly baseBranch?: string;
  readonly mergeBranches?: readonly string[];
  readonly failureReason?: string;
  /** When the current claim was taken. The sweep rolls back claims that are too old. */
  readonly claimedAt?: string;
  readonly updatedAt: string;
}

/** Terminal statuses of a coding task (ABCA: `cdk/src/constructs/task-status.ts`). */
export type TaskTerminalStatus = 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT';

/**
 * A coding task reached a terminal state.
 * ABCA: a TaskTable stream record consumed by `orchestration-reconciler.ts`.
 */
export interface TaskFinishedEvent {
  readonly type: 'task_finished';
  readonly taskId: string;
  readonly status: TaskTerminalStatus;
  readonly branchName?: string;
  readonly prNumber?: number;
  /** Undefined means "no build result was reported", which is NOT a pass here. */
  readonly buildPassed?: boolean;
}

/**
 * A pull request was closed, merged or not.
 * ABCA has no equivalent for orchestrations: `github-webhook.ts` ignores
 * `pull_request` events. This event is what closes that gap.
 */
export interface PullRequestClosedEvent {
  readonly type: 'pr_closed';
  readonly repo: string;
  readonly branchName: string;
  readonly merged: boolean;
}

export type PlanEvent = TaskFinishedEvent | PullRequestClosedEvent;
