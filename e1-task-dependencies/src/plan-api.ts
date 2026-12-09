/**
 * The API for task plans. Any caller (CLI, script, another service) can run
 * dependent tasks in order, without a Linear or Jira ticket.
 *
 *   POST   /v1/plans                           submitPlan
 *   GET    /v1/plans/{plan_id}                 getPlan
 *   POST   /v1/plans/{plan_id}/tasks/{key}/retry  retryTask
 *   DELETE /v1/plans/{plan_id}                 cancelPlan
 *
 * ABCA has the engine but no such entry point: `declarativeGraphSource`
 * (cdk/src/handlers/shared/orchestration-graph-source.ts) is documented as the
 * slot for "a CLI / API request body carrying tasks + depends_on edges", and
 * nothing in src/ calls it. In ABCA these would be two Lambda handlers next to
 * create-task.ts, routed in cdk/src/constructs/task-api.ts.
 *
 * Responses use ABCA's envelope: `{ data }` on success, `{ error: { code, message } }` on failure.
 */

import { createHash, randomUUID } from 'node:crypto';
import { validateGraph } from './graph';
import type { Deps } from './release';
import { downstreamOf, releaseUnblocked } from './release';
import type { SubmitPlanRequest } from './request';
import { parseSubmitPlanRequest } from './request';
import type { PlanRecord, PlanTaskRow, RowStatus } from './types';
import { TERMINAL_ROW_STATUSES } from './types';

export interface ApiResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: { readonly data: unknown } | { readonly error: { readonly code: string; readonly message: string } };
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

// ── POST /v1/plans ──────────────────────────────────────────────────────────

export async function submitPlan(
  deps: Deps,
  ownerId: string,
  body: unknown,
  idempotencyKey?: string,
): Promise<ApiResponse> {
  if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return error(400, 'VALIDATION_ERROR', 'Idempotency-Key must be 1-128 letters, digits, _ or -.');
  }
  const parsed = parseSubmitPlanRequest(body);
  if (!parsed.ok) return error(400, 'VALIDATION_ERROR', parsed.message);
  const request = parsed.request;

  // Validate the graph BEFORE storing anything or starting any agent.
  const nodes = request.tasks.map((t) => ({ key: t.key, dependsOn: [...new Set(t.depends_on ?? [])] }));
  const graph = validateGraph(nodes);
  if (!graph.ok) return error(400, 'INVALID_PLAN', graph.message);

  // Same owner + same Idempotency-Key → same plan id, so a retried POST finds
  // its plan. The owner is part of the hash, so two users who pick the same key
  // can never land on each other's plan.
  const planId = idempotencyKey
    ? `plan_${sha256(`${ownerId}:${idempotencyKey}`).slice(0, 32)}`
    : `plan_${randomUUID().replace(/-/g, '')}`;
  const now = deps.clock.now().toISOString();
  const plan: PlanRecord = {
    planId,
    ownerId,
    repo: request.repo,
    finishOn: request.finish_on ?? 'pr_green',
    ...(request.title !== undefined && { title: request.title }),
    ...(request.description !== undefined && { description: request.description }),
    fingerprint: fingerprintOf(request),
    cancelled: false,
    createdAt: now,
  };
  const rows: PlanTaskRow[] = request.tasks.map((t, i) => ({
    planId,
    key: t.key,
    ...(t.title !== undefined && { title: t.title }),
    description: t.description,
    dependsOn: nodes[i]!.dependsOn,
    status: nodes[i]!.dependsOn.length === 0 ? 'ready' : 'blocked',
    attempt: 0,
    updatedAt: now,
  }));

  // Atomic: either this call creates the plan, or it already existed.
  const created = await deps.store.createPlanIfAbsent(plan, rows);
  if (!created) {
    const existing = await deps.store.getPlan(planId);
    if (!existing || existing.fingerprint !== plan.fingerprint) {
      // Never "extend" or overwrite a running plan because a key was reused.
      // (ABCA's discovery step would treat a second seed of the same id as an extend.)
      return error(409, 'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used for a different plan. Use a new key for a new plan.');
    }
    return { ...ok(200, await summarize(deps, existing)), headers: { 'Idempotent-Replay': 'true' } };
  }

  await releaseUnblocked(deps, planId); // starts the tasks with no dependencies
  return ok(201, await summarize(deps, plan));
}

// ── GET /v1/plans/{plan_id} ─────────────────────────────────────────────────

export async function getPlan(deps: Deps, ownerId: string, planId: string): Promise<ApiResponse> {
  const plan = await ownedPlan(deps, ownerId, planId);
  if (!plan) return notFound();
  return ok(200, await summarize(deps, plan));
}

// ── POST /v1/plans/{plan_id}/tasks/{key}/retry ──────────────────────────────

/**
 * Retry ONE failed task, after a human has fixed the cause.
 *
 * - The task gets a new attempt number, so a new idempotency key: replaying the
 *   old key would return the dead task (ABCA hit this; see the "RETRY REPLAY FIX"
 *   comment in orchestration-release.ts).
 * - If it already has an open PR, the release continues on that PR
 *   (ABCA: pr-iteration-v1). ABCA's epic retry always starts a new task on a new
 *   branch, even when a PR exists; only a human comment continues on the PR.
 * - Dependents that were skipped ONLY because of this task go back to `blocked`.
 *   A dependent that also waits on a different failed task stays skipped,
 *   otherwise it would sit in `blocked` forever.
 */
export async function retryTask(deps: Deps, ownerId: string, planId: string, key: string): Promise<ApiResponse> {
  const plan = await ownedPlan(deps, ownerId, planId);
  if (!plan) return notFound();
  if (plan.cancelled) return error(409, 'PLAN_CANCELLED', 'The plan was cancelled; submit a new plan instead.');

  const rows = await deps.store.listRows(planId);
  const row = rows.find((r) => r.key === key);
  if (!row) return error(404, 'TASK_NOT_FOUND', `Task "${key}" is not in this plan.`);
  if (row.status !== 'failed') {
    return error(409, 'NOT_RETRYABLE',
      `Only a failed task can be retried; "${key}" is ${row.status}. A skipped task comes back when the task it depends on is retried.`);
  }

  const succeeded = new Set(rows.filter((r) => r.status === 'succeeded').map((r) => r.key));
  const now = deps.clock.now().toISOString();
  const reset = await deps.store.updateIf(planId, key, ['failed'], {
    status: row.dependsOn.every((d) => succeeded.has(d)) ? 'ready' : 'blocked',
    attempt: row.attempt + 1,
    taskId: undefined,       // a late event from the old attempt now matches nothing
    failureReason: undefined,
    warning: undefined,
    // A closed or merged PR cannot be continued: start fresh on a new branch.
    ...(row.prState !== undefined && { prNumber: undefined, branchName: undefined, prState: undefined }),
    updatedAt: now,
  });
  if (!reset) return error(409, 'NOT_RETRYABLE', `Task "${key}" changed state; read the plan and try again.`);

  const otherFailed = new Set(rows.filter((r) => r.status === 'failed' && r.key !== key).map((r) => r.key));
  for (const dependentKey of downstreamOf(rows, key)) {
    if (upstreamOf(rows, dependentKey).some((u) => otherFailed.has(u))) continue;
    await deps.store.updateIf(planId, dependentKey, ['skipped'], { status: 'blocked', failureReason: undefined, updatedAt: now });
  }

  await releaseUnblocked(deps, planId);
  return ok(200, await summarize(deps, plan));
}

// ── DELETE /v1/plans/{plan_id} ──────────────────────────────────────────────

/**
 * Abandon a plan. Nothing new starts: waiting tasks become `skipped`.
 * Tasks already running are left alone and listed: stopping a running agent is
 * the task layer's job (ABCA: DELETE /v1/tasks/{task_id}), and when one finishes
 * its dependents are not started because the plan is cancelled.
 */
export async function cancelPlan(deps: Deps, ownerId: string, planId: string): Promise<ApiResponse> {
  const plan = await ownedPlan(deps, ownerId, planId);
  if (!plan) return notFound();
  await deps.store.cancelPlan(planId);

  const now = deps.clock.now().toISOString();
  for (const row of await deps.store.listRows(planId)) {
    await deps.store.updateIf(planId, row.key, ['blocked', 'ready'], {
      status: 'skipped',
      failureReason: 'plan was cancelled',
      updatedAt: now,
    });
  }
  return ok(200, await summarize(deps, { ...plan, cancelled: true }));
}

// ── Summary ─────────────────────────────────────────────────────────────────

export type PlanStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface PlanSummary {
  readonly plan_id: string;
  readonly repo: string;
  readonly finish_on: string;
  /** Derived from the rows on every read and never stored, so it cannot disagree with them. */
  readonly status: PlanStatus;
  readonly counts: Readonly<Record<RowStatus, number>>;
  readonly tasks: readonly Record<string, unknown>[];
  /** Things a human should look at, e.g. work running on top of a rejected PR. */
  readonly warnings: readonly string[];
}

async function summarize(deps: Deps, plan: PlanRecord): Promise<PlanSummary> {
  const rows = (await deps.store.listRows(plan.planId)).sort((a, b) => a.key.localeCompare(b.key));
  const counts: Record<RowStatus, number> = {
    blocked: 0, ready: 0, releasing: 0, released: 0, awaiting_merge: 0, succeeded: 0, failed: 0, skipped: 0,
  };
  for (const r of rows) counts[r.status] += 1;

  const anyActive = rows.some((r) => !TERMINAL_ROW_STATUSES.has(r.status));
  const anyBad = counts.failed > 0 || counts.skipped > 0;
  const status: PlanStatus = anyActive ? 'running'
    : plan.cancelled ? 'cancelled'
      : anyBad ? 'failed' : 'succeeded';

  const warnings: string[] = [];
  for (const r of rows.filter((x) => x.warning !== undefined)) warnings.push(`"${r.key}" ${r.warning}.`);
  for (const r of rows.filter((x) => x.prState === 'closed')) {
    const started = [...downstreamOf(rows, r.key)]
      .filter((k) => ['releasing', 'released', 'awaiting_merge', 'succeeded'].includes(rows.find((x) => x.key === k)!.status));
    if (started.length > 0) {
      warnings.push(`"${r.key}" had its PR closed without merging, but ${started.map((k) => `"${k}"`).join(', ')} already started on top of it.`);
    }
  }

  return {
    plan_id: plan.planId,
    repo: plan.repo,
    finish_on: plan.finishOn,
    status,
    counts,
    tasks: rows.map((r) => ({
      key: r.key,
      status: r.status,
      depends_on: r.dependsOn,
      attempt: r.attempt,
      ...(r.taskId !== undefined && { task_id: r.taskId }),
      ...(r.branchName !== undefined && { branch_name: r.branchName }),
      ...(r.prNumber !== undefined && { pr_number: r.prNumber }),
      ...(r.baseBranch !== undefined && { base_branch: r.baseBranch }),
      ...(r.mergeBranches !== undefined && r.mergeBranches.length > 0 && { merge_branches: r.mergeBranches }),
      ...(r.failureReason !== undefined && { failure_reason: r.failureReason }),
    })),
    warnings,
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Another user's plan is reported as not found, so the API does not reveal that it exists. */
async function ownedPlan(deps: Deps, ownerId: string, planId: string): Promise<PlanRecord | undefined> {
  const plan = await deps.store.getPlan(planId);
  return plan && plan.ownerId === ownerId ? plan : undefined;
}

function upstreamOf(rows: readonly PlanTaskRow[], key: string): string[] {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const seen = new Set<string>();
  const queue = [...(byKey.get(key)?.dependsOn ?? [])];
  while (queue.length > 0) {
    const next = queue.shift() as string;
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...(byKey.get(next)?.dependsOn ?? []));
  }
  return [...seen];
}

/** Order-independent hash of the request: reordering tasks or edges is the same plan. */
function fingerprintOf(request: SubmitPlanRequest): string {
  const canonical = {
    repo: request.repo,
    finish_on: request.finish_on ?? 'pr_green',
    title: request.title ?? '',
    description: request.description ?? '',
    tasks: [...request.tasks]
      .map((t) => ({ key: t.key, title: t.title ?? '', description: t.description, depends_on: [...new Set(t.depends_on ?? [])].sort() }))
      .sort((a, b) => a.key.localeCompare(b.key)),
  };
  return sha256(JSON.stringify(canonical));
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function ok(status: number, data: unknown): ApiResponse {
  return { status, body: { data } };
}

function error(status: number, code: string, message: string): ApiResponse {
  return { status, body: { error: { code, message } } };
}

function notFound(): ApiResponse {
  return error(404, 'PLAN_NOT_FOUND', 'Plan not found.');
}
