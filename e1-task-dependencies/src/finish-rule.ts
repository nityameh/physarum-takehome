/**
 * ONE definition of "this task is finished, its dependents may start".
 *
 * ABCA writes its rule (`status === 'COMPLETED' && build_passed !== false`)
 * in three places that can drift apart:
 *   - shared/orchestration-reconcile.ts:84-86            (isSuccess, main path)
 *   - orchestration-reconciler.ts:1195                   (re-stack path)
 *   - reconcile-stranded-orchestrations.ts:107-109       (taskIsSuccess, sweep)
 * Here every caller uses `judgeTaskFinished`.
 *
 * Two deliberate differences from ABCA:
 *   1. A MISSING build result is not a pass. ABCA's `!== false` lets `undefined`
 *      through, so a dependent can start on code whose build was never checked.
 *   2. A COMPLETED task with no PR is not a success: it delivered nothing for a
 *      dependent to build on.
 */

import type { FinishOn, PullRequestState, TaskFinishedEvent } from './types';

export type FinishVerdict =
  | { readonly verdict: 'succeeded' }
  /** `finish_on: merged` and the PR is green: dependents wait for a human merge. */
  | { readonly verdict: 'awaiting_merge' }
  | { readonly verdict: 'failed'; readonly reason: string };

export function judgeTaskFinished(event: TaskFinishedEvent, finishOn: FinishOn): FinishVerdict {
  if (event.status !== 'COMPLETED') {
    return { verdict: 'failed', reason: `task ended ${event.status}` };
  }
  if (event.prNumber === undefined) {
    return { verdict: 'failed', reason: 'task completed without opening a pull request' };
  }
  if (event.buildPassed === undefined) {
    return { verdict: 'failed', reason: 'no build result was reported, so the PR is not known to be green' };
  }
  if (!event.buildPassed) {
    return { verdict: 'failed', reason: 'the build failed on the pull request' };
  }
  return finishOn === 'merged' ? { verdict: 'awaiting_merge' } : { verdict: 'succeeded' };
}

/**
 * Combine the task's own verdict with what GitHub said about its PR. The PR
 * fact wins, because it records a human decision:
 *   - closed without merging → failed, whatever the task reported (abandoned);
 *   - merged → succeeded, whatever the build said (a human accepted the code).
 *     A red or missing build is kept as a warning rather than dropped silently.
 * With no PR event yet, the task's own verdict stands.
 */
export function applyPullRequestState(
  judged: FinishVerdict,
  prState: PullRequestState | undefined,
): FinishVerdict & { readonly warning?: string } {
  if (prState === 'closed') {
    return { verdict: 'failed', reason: 'pull request was closed without merging' };
  }
  if (prState === 'merged') {
    return judged.verdict === 'failed'
      ? { verdict: 'succeeded', warning: `was merged by a human although ${judged.reason}` }
      : { verdict: 'succeeded' };
  }
  return judged;
}
