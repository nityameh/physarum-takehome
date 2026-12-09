/**
 * One interface, two schedulers: the AI's naive design and our E1. The three
 * tests are written ONCE against this interface and run against both, so the
 * comparison is like for like.
 *
 * Both sides see the same world:
 *   - a coding task ends → its result is written to the task table ONLY. No event
 *     is delivered here, so the only way either design can notice is its scan
 *     (naive: `scanOnce`; E1: `sweep`, its backstop). E1's event path is the
 *     faster path and is tested in e1-task-dependencies/; here we test the scan
 *     because the scan is what the AI proposed.
 *   - GitHub closes a PR → recorded where each design can see it (naive: on the
 *     task record; E1: its `pr_closed` event).
 *   - the same fake launcher, which counts every agent started.
 */

import { FakeLauncher, FakeTaskStatus, ManualClock } from '../../e1-task-dependencies/src/fakes';
import type { PlanSummary } from '../../e1-task-dependencies/src/plan-api';
import { getPlan, submitPlan } from '../../e1-task-dependencies/src/plan-api';
import { handleEvent } from '../../e1-task-dependencies/src/reconciler';
import type { Deps } from '../../e1-task-dependencies/src/release';
import { InMemoryPlanStore } from '../../e1-task-dependencies/src/store';
import { sweep } from '../../e1-task-dependencies/src/sweep';
import type { FinishOn, TaskTerminalStatus } from '../../e1-task-dependencies/src/types';
import { InMemoryNaiveTaskTable, scanOnce, submitTasks } from './naive-scheduler';

export const OWNER = 'user-alice';
export const REPO = 'org/orders-service';

export interface TaskSpec {
  readonly key: string;
  readonly dependsOn?: readonly string[];
}

/** How a coding task ended, as the platform records it. */
export interface TaskOutcome {
  readonly status: TaskTerminalStatus;
  /** Undefined = the agent reported no build result. */
  readonly buildPassed?: boolean;
  /** Did the agent open a PR? Default true. */
  readonly openedPr?: boolean;
}

export const GREEN: TaskOutcome = { status: 'COMPLETED', buildPassed: true };

export type SubmitResult = { readonly accepted: true } | { readonly accepted: false; readonly reason: string };
export type PlanState = 'running' | 'succeeded' | 'failed';

export interface SchedulerUnderTest {
  readonly name: 'naive' | 'e1';
  readonly launcher: FakeLauncher;
  submit(tasks: readonly TaskSpec[]): Promise<SubmitResult>;
  /** Task `key` ends. Written to the task table only; nothing is triggered. */
  taskEnds(key: string, outcome: TaskOutcome): Promise<void>;
  /** GitHub closed the PR of task `key`. */
  prClosed(key: string, merged: boolean): Promise<void>;
  /** One run of the scheduled scan. */
  scan(): Promise<void>;
  /** The task's scheduler-level state, and why, if the scheduler says. */
  stateOf(key: string): Promise<{ readonly status: string; readonly reason?: string }>;
  branchOf(key: string): Promise<string | undefined>;
  planState(): Promise<PlanState>;
}

/** Every task gets a unique description, so its agent starts can be counted. */
export function descriptionOf(key: string): string {
  return `Do ${key}.`;
}

/** How many agents were started for task `key`. Must be exactly 1 once it has started. */
export function startsOf(s: SchedulerUnderTest, key: string): number {
  return s.launcher.started.filter((x) => x.call.description === descriptionOf(key)).length;
}

/** The branch the latest agent for `key` started from. */
export function baseOf(s: SchedulerUnderTest, key: string): string | undefined {
  const starts = s.launcher.started.filter((x) => x.call.description === descriptionOf(key));
  const last = starts[starts.length - 1]?.call;
  return last?.op === 'create' ? last.baseBranch : undefined;
}

let prCounter = 100;

// ── The AI's design ─────────────────────────────────────────────────────────

export function naiveScheduler(): SchedulerUnderTest & { readonly table: InMemoryNaiveTaskTable } {
  const table = new InMemoryNaiveTaskTable();
  const launcher = new FakeLauncher();

  const find = async (key: string) => (await table.listAll()).find((t) => t.id === key);

  return {
    name: 'naive',
    launcher,
    table,
    async submit(tasks) {
      await submitTasks(table, REPO, tasks.map((t) => ({ id: t.key, description: descriptionOf(t.key), dependsOn: t.dependsOn ?? [] })));
      return { accepted: true };
    },
    async taskEnds(key, outcome) {
      const withPr = outcome.openedPr ?? true;
      await table.update(key, {
        status: outcome.status,
        ...(outcome.buildPassed !== undefined && { buildPassed: outcome.buildPassed }),
        ...(withPr && { prNumber: prCounter++, prState: 'open' as const }),
      });
    },
    async prClosed(key, merged) {
      await table.update(key, { prState: merged ? 'merged' : 'closed' });
    },
    async scan() {
      await scanOnce(table, launcher, OWNER);
    },
    async stateOf(key) {
      return { status: (await find(key))?.status ?? 'missing' };
    },
    async branchOf(key) {
      return (await find(key))?.branchName;
    },
    async planState() {
      // The design has no plan status. The fairest reading: done when every task
      // has ended; failed if any task did not complete.
      const all = await table.listAll();
      if (all.some((t) => t.status === 'PENDING' || t.status === 'RUNNING')) return 'running';
      return all.every((t) => t.status === 'COMPLETED') ? 'succeeded' : 'failed';
    },
  };
}

// ── Our E1 ──────────────────────────────────────────────────────────────────

export function e1Scheduler(finishOn: FinishOn = 'pr_green'): SchedulerUnderTest & { readonly store: InMemoryPlanStore } {
  const store = new InMemoryPlanStore();
  const launcher = new FakeLauncher();
  const clock = new ManualClock();
  const taskStatus = new FakeTaskStatus();
  const deps: Deps = { store, launcher, clock, defaultBranch: 'main' };
  let planId: string | undefined;

  const row = async (key: string) => (planId ? store.getRow(planId, key) : undefined);

  return {
    name: 'e1',
    launcher,
    store,
    async submit(tasks) {
      const res = await submitPlan(deps, OWNER, {
        repo: REPO,
        finish_on: finishOn,
        tasks: tasks.map((t) => ({ key: t.key, description: descriptionOf(t.key), depends_on: [...(t.dependsOn ?? [])] })),
      });
      if (res.status === 201) {
        planId = (res.body as { data: PlanSummary }).data.plan_id;
        return { accepted: true };
      }
      return { accepted: false, reason: (res.body as { error: { message: string } }).error.message };
    },
    async taskEnds(key, outcome) {
      const r = await row(key);
      if (!r?.taskId) throw new Error(`task "${key}" has not started, so it cannot end`);
      const withPr = outcome.openedPr ?? true;
      taskStatus.states.set(r.taskId, {
        type: 'task_finished',
        taskId: r.taskId,
        status: outcome.status,
        ...(r.branchName !== undefined && { branchName: r.branchName }),
        ...(withPr && { prNumber: prCounter++ }),
        ...(outcome.buildPassed !== undefined && { buildPassed: outcome.buildPassed }),
      });
    },
    async prClosed(key, merged) {
      const r = await row(key);
      if (!r?.branchName) throw new Error(`task "${key}" has no branch, so it has no PR`);
      await handleEvent(deps, { type: 'pr_closed', repo: REPO, branchName: r.branchName, merged });
    },
    async scan() {
      await sweep({ ...deps, taskStatus, claimTimeoutMs: 5 * 60_000 });
    },
    async stateOf(key) {
      const r = await row(key);
      return r ? { status: r.status, ...(r.failureReason !== undefined && { reason: r.failureReason }) } : { status: 'missing' };
    },
    async branchOf(key) {
      return (await row(key))?.branchName;
    },
    async planState() {
      if (!planId) return 'running';
      const res = await getPlan(deps, OWNER, planId);
      const status = (res.body as { data: PlanSummary }).data.status;
      return status === 'cancelled' ? 'failed' : status;
    },
  };
}
