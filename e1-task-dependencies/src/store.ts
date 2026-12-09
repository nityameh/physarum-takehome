/**
 * Storage for plans and their task rows.
 *
 * ABCA equivalent: the OrchestrationTable in DynamoDB
 * (cdk/src/constructs/orchestration-table.ts), read and written through
 * cdk/src/handlers/shared/orchestration-store.ts.
 *
 * The whole design rests on ONE primitive, `updateIf`: change a row only if its
 * status is still what the caller expects. In DynamoDB that is
 *
 *   UpdateExpression:    SET #status = :new, ...
 *   ConditionExpression: #status IN (:expected1, :expected2)
 *
 * and DynamoDB evaluates the condition and the write as one atomic step on the
 * server. Two callers racing for the same row cannot both succeed: the second
 * gets ConditionalCheckFailedException. That is what makes "start B exactly
 * once" possible without locks.
 */

import type { PlanRecord, PlanTaskRow, PullRequestState, RowStatus } from './types';
import { TERMINAL_ROW_STATUSES } from './types';

/** A patch for `updateIf`. A key set to `undefined` removes that attribute (DynamoDB `REMOVE`). */
export type RowPatch = { -readonly [K in keyof PlanTaskRow]?: PlanTaskRow[K] | undefined };

export interface PlanStore {
  /**
   * Store a new plan and all its rows, only if `planId` is not taken.
   * Returns false when the plan already exists (the caller's replay path).
   * DynamoDB: one TransactWriteItems with `attribute_not_exists(plan_id)` on the meta row.
   */
  createPlanIfAbsent(plan: PlanRecord, rows: readonly PlanTaskRow[]): Promise<boolean>;
  getPlan(planId: string): Promise<PlanRecord | undefined>;
  /** Mark the plan cancelled. Returns false if it already was. */
  cancelPlan(planId: string): Promise<boolean>;
  listRows(planId: string): Promise<PlanTaskRow[]>;
  getRow(planId: string, key: string): Promise<PlanTaskRow | undefined>;
  /** ABCA: the `ChildTaskIndex` GSI, which maps a finished task back to its row. */
  findRowByTaskId(taskId: string): Promise<PlanTaskRow | undefined>;
  /** ABCA: the `ChildBranchIndex` GSI, built but currently unused. A PR event arrives keyed by branch. */
  findRowByBranch(repo: string, branchName: string): Promise<PlanTaskRow | undefined>;
  /** Plans that still have work in progress. The sweep's input. */
  listActivePlanIds(): Promise<string[]>;
  /**
   * Atomic check-and-set. Applies `patch` only if the row's current status is in
   * `expected` (and, when `condition.prState` is given, its PR state is still
   * that value). Returns true if this caller's write was applied.
   *
   * The PR-state check is optimistic concurrency: a caller that DECIDED based
   * on the PR state it read makes its write conditional on that state, so a PR
   * event landing in between rejects the write and the caller decides again.
   * DynamoDB: `... AND (attribute_not_exists(pr_state))` or `... AND pr_state = :p`.
   */
  updateIf(
    planId: string,
    key: string,
    expected: readonly RowStatus[],
    patch: RowPatch,
    condition?: RowCondition,
  ): Promise<boolean>;
}

/** Extra conditions for `updateIf`. `prState: 'none'` means "no PR event recorded yet". */
export interface RowCondition {
  readonly prState?: PullRequestState | 'none';
}

/**
 * In-memory implementation used by the tests and the demo.
 *
 * Why it is a faithful stand-in for DynamoDB's conditional write: JavaScript
 * runs one piece of code at a time, and another caller can only run at an
 * `await`. Each method below reads, checks and writes with no `await` in
 * between, so no other caller can run in the middle. That gives the same
 * guarantee DynamoDB gives on the server. Values are cloned on the way in and
 * out, so a caller holding a row object cannot change stored state by mutating it.
 */
export class InMemoryPlanStore implements PlanStore {
  private readonly plans = new Map<string, PlanRecord>();
  private readonly rows = new Map<string, Map<string, PlanTaskRow>>();

  async createPlanIfAbsent(plan: PlanRecord, rows: readonly PlanTaskRow[]): Promise<boolean> {
    if (this.plans.has(plan.planId)) return false;
    this.plans.set(plan.planId, clone(plan));
    this.rows.set(plan.planId, new Map(rows.map((r) => [r.key, clone(r)])));
    return true;
  }

  async getPlan(planId: string): Promise<PlanRecord | undefined> {
    const plan = this.plans.get(planId);
    return plan && clone(plan);
  }

  async cancelPlan(planId: string): Promise<boolean> {
    const plan = this.plans.get(planId);
    if (!plan || plan.cancelled) return false;
    this.plans.set(planId, { ...plan, cancelled: true });
    return true;
  }

  async listRows(planId: string): Promise<PlanTaskRow[]> {
    return [...(this.rows.get(planId)?.values() ?? [])].map(clone);
  }

  async getRow(planId: string, key: string): Promise<PlanTaskRow | undefined> {
    const row = this.rows.get(planId)?.get(key);
    return row && clone(row);
  }

  async findRowByTaskId(taskId: string): Promise<PlanTaskRow | undefined> {
    for (const planRows of this.rows.values()) {
      for (const row of planRows.values()) if (row.taskId === taskId) return clone(row);
    }
    return undefined;
  }

  async findRowByBranch(repo: string, branchName: string): Promise<PlanTaskRow | undefined> {
    for (const [planId, planRows] of this.rows) {
      if (this.plans.get(planId)?.repo !== repo) continue;
      for (const row of planRows.values()) if (row.branchName === branchName) return clone(row);
    }
    return undefined;
  }

  async listActivePlanIds(): Promise<string[]> {
    return [...this.rows.entries()]
      .filter(([planId, planRows]) => {
        const plan = this.plans.get(planId);
        if (!plan) return false;
        const active = [...planRows.values()].some((r) => !TERMINAL_ROW_STATUSES.has(r.status));
        return active;
      })
      .map(([planId]) => planId)
      .sort();
  }

  async updateIf(
    planId: string,
    key: string,
    expected: readonly RowStatus[],
    patch: RowPatch,
    condition: RowCondition = {},
  ): Promise<boolean> {
    // Read, check, write: no `await` in between, so this is atomic.
    const planRows = this.rows.get(planId);
    const current = planRows?.get(key);
    if (!planRows || !current || !expected.includes(current.status)) return false;
    if (condition.prState !== undefined && (current.prState ?? 'none') !== condition.prState) return false;

    const next: Record<string, unknown> = { ...current };
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) delete next[field];
      else next[field] = value;
    }
    planRows.set(key, clone(next as unknown as PlanTaskRow));
    return true;
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
