/**
 * Reacting to events: a task finished, or a pull request was closed.
 *
 * ABCA equivalent: cdk/src/handlers/orchestration-reconciler.ts, which consumes
 * the TaskTable DynamoDB Stream. The work grows with the number of tasks that
 * FINISH, not the number of tasks that EXIST: nothing scans the table on a timer
 * to find work. The sweep (sweep.ts) is only a backstop for lost events.
 *
 * Every handler is safe to run twice for the same event (streams deliver at
 * least once). The first write is conditional on the row's current status, so a
 * duplicate delivery finds the row already moved and does nothing.
 */

import { applyPullRequestState, judgeTaskFinished } from './finish-rule';
import type { Deps, ReleaseOutcome, SkipResult } from './release';
import { releaseUnblocked, skipDependents } from './release';
import type { PlanEvent, PullRequestClosedEvent, PullRequestState, RowStatus, TaskFinishedEvent } from './types';

export type EventResult =
  | { readonly kind: 'ignored'; readonly reason: string }
  /** A PR fact was stored on a row whose status it does not change (yet). Later decisions read it. */
  | { readonly kind: 'recorded'; readonly key: string; readonly prState: PullRequestState }
  | {
    readonly kind: 'applied';
    readonly key: string;
    readonly newStatus: 'succeeded' | 'awaiting_merge' | 'failed';
    readonly skipped: readonly string[];
    /** Dependents already running on work that has just been invalidated. A human should look. */
    readonly alreadyStarted: readonly string[];
    readonly released: readonly ReleaseOutcome[];
  };

/**
 * How many times a handler re-reads and re-decides when its conditional write
 * loses to a concurrent change. Each lost round means another event really did
 * land on the same row, so a handful is plenty; past it, the sweep settles the row.
 */
const MAX_ROUNDS = 3;

export async function handleEvent(deps: Deps, event: PlanEvent): Promise<EventResult> {
  return event.type === 'task_finished' ? onTaskFinished(deps, event) : onPullRequestClosed(deps, event);
}

/**
 * A task finished. The verdict combines what the task reported with what GitHub
 * already said about its PR (`applyPullRequestState`): a PR closed or merged
 * while the task was still running must not be forgotten.
 *
 * The write is conditional on the status AND on the PR state this handler read.
 * If a PR event lands between the read and the write, the write is rejected and
 * the next round decides again with the new fact (optimistic concurrency).
 */
async function onTaskFinished(deps: Deps, event: TaskFinishedEvent): Promise<EventResult> {
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    // Looked up by the row's CURRENT task id, so a late event from an earlier
    // attempt (the row has since been retried with a new task) finds nothing.
    const row = await deps.store.findRowByTaskId(event.taskId);
    if (!row) return { kind: 'ignored', reason: 'task is not the current task of any plan row' };
    if (row.status !== 'released') return { kind: 'ignored', reason: 'row already settled (duplicate or late event)' };
    const plan = await deps.store.getPlan(row.planId);
    if (!plan) return { kind: 'ignored', reason: 'plan not found' };

    const decided = applyPullRequestState(judgeTaskFinished(event, plan.finishOn), row.prState);
    const moved = await deps.store.updateIf(plan.planId, row.key, ['released'], {
      status: decided.verdict,
      ...(event.branchName !== undefined && { branchName: event.branchName }),
      ...(event.prNumber !== undefined && { prNumber: event.prNumber }),
      failureReason: decided.verdict === 'failed' ? decided.reason : undefined,
      warning: decided.warning,
      updatedAt: deps.clock.now().toISOString(),
    }, { prState: row.prState ?? 'none' });
    if (moved) return afterVerdict(deps, plan.planId, row.key, decided.verdict);
    // Lost the write: a duplicate settled the row, or a PR event changed it. Re-read.
  }
  return { kind: 'ignored', reason: 'row kept changing under concurrent events; the sweep will settle it' };
}

/**
 * A pull request was closed, merged or not. ABCA does not handle this for plans
 * at all (github-webhook.ts acks and ignores `pull_request` events), so an
 * abandoned PR is invisible and its dependents keep running on rejected code.
 *
 * The event can arrive in ANY row status, so it does two things:
 *   1. If the fact decides the row now, apply it:
 *      - merged, row `awaiting_merge` → `succeeded`; dependents start from the default branch.
 *      - closed, row `released` (task still running) → `failed` at once; dependents skipped.
 *        The task's own "finished" event, when it comes, finds the row settled and is ignored.
 *      - closed, row `awaiting_merge` → `failed`; dependents skipped before they start.
 *      - closed, row `succeeded` (pr_green: dependents may ALREADY be running) → `failed`;
 *        unstarted dependents are skipped, started ones reported in `alreadyStarted`.
 *   2. Otherwise, RECORD it on the row (`prState`), so later decisions see it:
 *      - merged while `released` → when the task finishes, it counts as succeeded.
 *      - closed or merged while `failed` / `ready` / `blocked` → a retry starts fresh
 *        instead of continuing on a PR that can no longer change.
 */
async function onPullRequestClosed(deps: Deps, event: PullRequestClosedEvent): Promise<EventResult> {
  const prState: PullRequestState = event.merged ? 'merged' : 'closed';
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const row = await deps.store.findRowByBranch(event.repo, event.branchName);
    if (!row) return { kind: 'ignored', reason: 'branch is not part of a plan' };
    const now = deps.clock.now().toISOString();
    const sameFacts = { prState: row.prState ?? 'none' } as const;

    const verdict = transitionFor(prState, row.status);
    if (verdict) {
      const moved = await deps.store.updateIf(row.planId, row.key, [row.status], {
        status: verdict,
        prState,
        ...(verdict === 'failed' && {
          failureReason: row.status === 'released'
            ? 'pull request was closed without merging while the task was still running'
            : 'pull request was closed without merging',
        }),
        updatedAt: now,
      }, sameFacts);
      if (moved) return afterVerdict(deps, row.planId, row.key, verdict);
      continue; // the row changed under us: re-read and decide again
    }

    if (row.prState === prState) return { kind: 'ignored', reason: 'PR event already recorded (duplicate delivery)' };
    const recorded = await deps.store.updateIf(row.planId, row.key, [row.status], { prState, updatedAt: now }, sameFacts);
    if (recorded) return { kind: 'recorded', key: row.key, prState };
  }
  return { kind: 'ignored', reason: 'row kept changing under concurrent events; the sweep will settle it' };
}

/** The status a PR event moves a row to right now, or undefined if it only needs recording. */
function transitionFor(prState: PullRequestState, status: RowStatus): 'succeeded' | 'failed' | undefined {
  if (prState === 'merged') return status === 'awaiting_merge' ? 'succeeded' : undefined;
  return status === 'released' || status === 'awaiting_merge' || status === 'succeeded' ? 'failed' : undefined;
}

async function afterVerdict(
  deps: Deps,
  planId: string,
  key: string,
  newStatus: 'succeeded' | 'awaiting_merge' | 'failed',
): Promise<EventResult> {
  let skip: SkipResult = { skipped: [], alreadyStarted: [] };
  let released: ReleaseOutcome[] = [];
  if (newStatus === 'failed') skip = await skipDependents(deps, planId, key);
  if (newStatus === 'succeeded') released = await releaseUnblocked(deps, planId);
  return { kind: 'applied', key, newStatus, skipped: skip.skipped, alreadyStarted: skip.alreadyStarted, released };
}
