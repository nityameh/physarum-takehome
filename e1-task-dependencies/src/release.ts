/**
 * Starting tasks: the exactly-once core.
 *
 * ABCA equivalent: `releaseChild` / `releaseReadyChildren` in
 * cdk/src/handlers/shared/orchestration-release.ts. ABCA uses the same order
 * (claim at :451-463, create at :520, settle at :619-633). Its comment at
 * :434-450 explains why the earlier create-then-claim design started tasks twice.
 *
 *   1. CLAIM    blocked|ready → releasing     conditional: only one caller wins
 *   2. LAUNCH   create a task, or continue on the task's existing PR
 *   3. SETTLE   releasing → released          (or back to ready on a transient
 *                                              error, or failed on a permanent one)
 */

import { selectBase } from './base-branch';
import type { Clock, LaunchResult, TaskLauncher } from './ports';
import type { PlanStore } from './store';
import type { PlanRecord, PlanTaskRow } from './types';
import { RELEASABLE_ROW_STATUSES } from './types';

export interface Deps {
  readonly store: PlanStore;
  readonly launcher: TaskLauncher;
  readonly clock: Clock;
  /** The repo's default branch. ABCA passes 'main' and the agent detects the real one. */
  readonly defaultBranch?: string;
}

export type ReleaseOutcome =
  | { readonly kind: 'released'; readonly key: string; readonly taskId: string; readonly mode: 'created' | 'continued' }
  /** Another caller holds (or already used) the claim. Nothing was started by this call. */
  | { readonly kind: 'lost_claim'; readonly key: string }
  /** Transient failure: the row is back in `ready` and will be retried by the next reconcile or sweep. */
  | { readonly kind: 'retry_later'; readonly key: string; readonly reason: string }
  /** Permanent failure: the row is `failed` and its dependents are `skipped`. */
  | { readonly kind: 'failed'; readonly key: string; readonly reason: string };

/** Claim one row and start its task. Safe to call from any number of callers at once. */
export async function releaseTask(deps: Deps, plan: PlanRecord, key: string): Promise<ReleaseOutcome> {
  const now = deps.clock.now().toISOString();

  // 1. CLAIM. If another caller got here first, stop: it will start the task.
  const won = await deps.store.updateIf(plan.planId, key, RELEASABLE_ROW_STATUSES, {
    status: 'releasing',
    claimedAt: now,
    updatedAt: now,
  });
  if (!won) return { kind: 'lost_claim', key };

  // From here on this caller owns the row until it settles the claim.
  const rows = await deps.store.listRows(plan.planId);
  const row = rows.find((r) => r.key === key) as PlanTaskRow;
  const predecessors = rows.filter((r) => row.dependsOn.includes(r.key));

  // 2. LAUNCH. A retried task that already has an open PR continues on it
  //    (ABCA: pr-iteration-v1). Otherwise start a fresh task.
  const idempotencyKey = `${plan.planId}_${row.key}_a${row.attempt}`;
  const description = buildTaskDescription(plan, row);
  let result: LaunchResult;
  let mode: 'created' | 'continued';
  let base: { baseBranch?: string; mergeBranches?: readonly string[] } = {};

  if (row.prNumber !== undefined && row.branchName && row.prState === undefined) {
    mode = 'continued';
    result = await safeLaunch(() => deps.launcher.continueOnPr({
      repo: plan.repo,
      description,
      branchName: row.branchName as string,
      prNumber: row.prNumber as number,
      idempotencyKey,
      ownerId: plan.ownerId,
    }));
  } else {
    mode = 'created';
    const selection = selectBase(predecessors, plan.finishOn, deps.defaultBranch ?? 'main');
    if (!selection.ok) {
      result = { kind: 'permanent_error', message: selection.reason };
    } else {
      base = { baseBranch: selection.baseBranch, mergeBranches: selection.mergeBranches };
      result = await safeLaunch(() => deps.launcher.create({
        repo: plan.repo,
        description,
        baseBranch: selection.baseBranch,
        mergeBranches: selection.mergeBranches,
        idempotencyKey,
        ownerId: plan.ownerId,
      }));
    }
  }

  // 3. SETTLE. Every write is conditional on still holding the claim, so a sweep
  //    that rolled back a stale claim in the meantime is not overwritten.
  const settledAt = deps.clock.now().toISOString();
  switch (result.kind) {
    case 'created':
      await deps.store.updateIf(plan.planId, key, ['releasing'], {
        status: 'released',
        taskId: result.taskId,
        branchName: result.branchName,
        ...base,
        // A fresh task has a new branch and no PR yet: drop the old attempt's PR
        // facts. A continued task keeps them, so a close recorded while it was
        // being launched still fails it when it finishes.
        ...(mode === 'created' && { prNumber: undefined, prState: undefined }),
        failureReason: undefined,
        warning: undefined,
        claimedAt: undefined,
        updatedAt: settledAt,
      });
      return { kind: 'released', key, taskId: result.taskId, mode };

    case 'transient_error':
      await deps.store.updateIf(plan.planId, key, ['releasing'], {
        status: 'ready',
        claimedAt: undefined,
        updatedAt: settledAt,
      });
      return { kind: 'retry_later', key, reason: result.message };

    case 'permanent_error': {
      const failed = await deps.store.updateIf(plan.planId, key, ['releasing'], {
        status: 'failed',
        failureReason: `could not start: ${result.message}`,
        claimedAt: undefined,
        updatedAt: settledAt,
      });
      if (failed) await skipDependents(deps, plan.planId, key);
      return { kind: 'failed', key, reason: result.message };
    }
  }
}

/**
 * Start every task whose dependencies have all succeeded.
 *
 * Reads the rows FRESH each time. That matters for fan-in: if B and C finish at
 * the same moment, each handler sees the other's success here, so D is not left
 * blocked. ABCA fixes the same race at orchestration-reconciler.ts:876-905.
 * Two handlers may both decide to release D; the claim lets only one of them do it.
 */
export async function releaseUnblocked(deps: Deps, planId: string): Promise<ReleaseOutcome[]> {
  const plan = await deps.store.getPlan(planId);
  if (!plan || plan.cancelled) return [];

  const rows = await deps.store.listRows(planId);
  const succeeded = new Set(rows.filter((r) => r.status === 'succeeded').map((r) => r.key));
  const releasable = rows
    .filter((r) => RELEASABLE_ROW_STATUSES.includes(r.status) && r.dependsOn.every((d) => succeeded.has(d)))
    .map((r) => r.key)
    .sort();

  const outcomes: ReleaseOutcome[] = [];
  for (const key of releasable) outcomes.push(await releaseTask(deps, plan, key));
  return outcomes;
}

/** A row in one of these states has a task that is running or has run. */
const STARTED_ROW_STATUSES: readonly PlanTaskRow['status'][] = ['releasing', 'released', 'awaiting_merge', 'succeeded'];

export interface SkipResult {
  /** Dependents moved to `skipped`. They will never start unless a human retries. */
  readonly skipped: readonly string[];
  /**
   * Dependents that had ALREADY started. This only happens when a predecessor is
   * invalidated after it counted as finished (its PR was closed unmerged under
   * `pr_green`). A scheduler cannot un-run them; they are reported so a human can decide.
   */
  readonly alreadyStarted: readonly string[];
}

/** Mark every direct and indirect dependent of `failedKey` as skipped. */
export async function skipDependents(deps: Pick<Deps, 'store' | 'clock'>, planId: string, failedKey: string): Promise<SkipResult> {
  const rows = await deps.store.listRows(planId);
  const downstream = downstreamOf(rows, failedKey);
  const now = deps.clock.now().toISOString();

  const skipped: string[] = [];
  const alreadyStarted: string[] = [];
  for (const row of rows.filter((r) => downstream.has(r.key)).sort((a, b) => a.key.localeCompare(b.key))) {
    const moved = await deps.store.updateIf(planId, row.key, RELEASABLE_ROW_STATUSES, {
      status: 'skipped',
      failureReason: `not started: dependency "${failedKey}" failed`,
      updatedAt: now,
    });
    if (moved) skipped.push(row.key);
    else if (STARTED_ROW_STATUSES.includes(row.status)) alreadyStarted.push(row.key);
  }
  return { skipped, alreadyStarted };
}

/** Every key that depends on `key`, directly or through other tasks. */
export function downstreamOf(rows: readonly PlanTaskRow[], key: string): Set<string> {
  const dependents = new Map<string, string[]>();
  for (const r of rows) for (const d of r.dependsOn) dependents.set(d, [...(dependents.get(d) ?? []), r.key]);

  const seen = new Set<string>();
  const queue = [...(dependents.get(key) ?? [])];
  while (queue.length > 0) {
    const next = queue.shift() as string;
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...(dependents.get(next) ?? []));
  }
  return seen;
}

/**
 * The task text the agent receives: the plan's shared context, then this task's
 * own text. ABCA does the same (`buildChildDescription`, orchestration-release.ts:306)
 * after an incident where parallel children each invented their own API contract.
 */
function buildTaskDescription(plan: PlanRecord, row: PlanTaskRow): string {
  const shared = [plan.title, plan.description].filter(Boolean).join('\n\n');
  const own = [row.title, row.description].filter(Boolean).join('\n\n');
  return shared ? `Context shared by every task in this plan:\n${shared}\n\nYour task:\n${own}` : own;
}

/** A launcher that throws is treated as a transient failure, not a crash of the reconciler. */
async function safeLaunch(launch: () => Promise<LaunchResult>): Promise<LaunchResult> {
  try {
    return await launch();
  } catch (err) {
    return { kind: 'transient_error', message: err instanceof Error ? err.message : String(err) };
  }
}
