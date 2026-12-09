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

import { judgeTaskFinished } from './finish-rule';
import type { Deps, ReleaseOutcome, SkipResult } from './release';
import { releaseUnblocked, skipDependents } from './release';
import type { PlanEvent, PullRequestClosedEvent, TaskFinishedEvent } from './types';

export type EventResult =
  | { readonly kind: 'ignored'; readonly reason: string }
  | {
    readonly kind: 'applied';
    readonly key: string;
    readonly newStatus: 'succeeded' | 'awaiting_merge' | 'failed';
    readonly skipped: readonly string[];
    /** Dependents already running on work that has just been invalidated. A human should look. */
    readonly alreadyStarted: readonly string[];
    readonly released: readonly ReleaseOutcome[];
  };

export async function handleEvent(deps: Deps, event: PlanEvent): Promise<EventResult> {
  return event.type === 'task_finished' ? onTaskFinished(deps, event) : onPullRequestClosed(deps, event);
}

async function onTaskFinished(deps: Deps, event: TaskFinishedEvent): Promise<EventResult> {
  // Looked up by the row's CURRENT task id, so a late event from an earlier
  // attempt (the row has since been retried with a new task) finds nothing.
  const row = await deps.store.findRowByTaskId(event.taskId);
  if (!row) return { kind: 'ignored', reason: 'task is not the current task of any plan row' };
  const plan = await deps.store.getPlan(row.planId);
  if (!plan) return { kind: 'ignored', reason: 'plan not found' };

  const judged = judgeTaskFinished(event, plan.finishOn);
  const now = deps.clock.now().toISOString();

  // Conditional on `released`: a duplicate delivery finds the row already moved.
  const moved = await deps.store.updateIf(plan.planId, row.key, ['released'], {
    status: judged.verdict,
    ...(event.branchName !== undefined && { branchName: event.branchName }),
    ...(event.prNumber !== undefined && { prNumber: event.prNumber }),
    failureReason: judged.verdict === 'failed' ? judged.reason : undefined,
    updatedAt: now,
  });
  if (!moved) return { kind: 'ignored', reason: 'row already settled (duplicate or late event)' };

  return afterVerdict(deps, plan.planId, row.key, judged.verdict);
}

/**
 * A PR was closed. ABCA does not handle this for plans at all (github-webhook.ts
 * acks and ignores `pull_request` events), so an abandoned PR is invisible and
 * its dependents keep running on rejected code.
 *
 * - merged, row `awaiting_merge`  → `succeeded`; dependents start from the default branch.
 * - not merged, row `awaiting_merge` → `failed`; dependents are skipped before they start.
 * - not merged, row `succeeded` (pr_green: dependents may ALREADY be running)
 *     → `failed`; dependents that have not started are skipped; the ones that
 *     have are reported in `alreadyStarted`, because a scheduler cannot un-run them.
 */
async function onPullRequestClosed(deps: Deps, event: PullRequestClosedEvent): Promise<EventResult> {
  const row = await deps.store.findRowByBranch(event.repo, event.branchName);
  if (!row) return { kind: 'ignored', reason: 'branch is not part of a plan' };
  const now = deps.clock.now().toISOString();

  if (event.merged) {
    const moved = await deps.store.updateIf(row.planId, row.key, ['awaiting_merge'], {
      status: 'succeeded',
      updatedAt: now,
    });
    if (!moved) return { kind: 'ignored', reason: 'row was not waiting for a merge' };
    return afterVerdict(deps, row.planId, row.key, 'succeeded');
  }

  const moved = await deps.store.updateIf(row.planId, row.key, ['awaiting_merge', 'succeeded'], {
    status: 'failed',
    prClosed: true,
    failureReason: 'pull request was closed without merging',
    updatedAt: now,
  });
  if (!moved) return { kind: 'ignored', reason: 'row is not in a state a PR close affects' };
  return afterVerdict(deps, row.planId, row.key, 'failed');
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
