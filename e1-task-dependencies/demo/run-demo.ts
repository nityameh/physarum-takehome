/**
 * npm run demo
 *
 * Walks one plan through its life and prints the rows after each step:
 *   add-column → add-endpoint → add-tests, plus add-docs that also needs add-column.
 * Then shows a failure: a second plan where the first task fails, and its
 * dependents are skipped instead of being built on broken code.
 */

import { FakeLauncher, ManualClock } from '../src/fakes';
import { getPlan, retryTask, submitPlan } from '../src/plan-api';
import type { PlanSummary } from '../src/plan-api';
import { handleEvent } from '../src/reconciler';
import type { Deps } from '../src/release';
import { InMemoryPlanStore } from '../src/store';
import type { TaskFinishedEvent } from '../src/types';

const OWNER = 'user-alice';
const store = new InMemoryPlanStore();
const launcher = new FakeLauncher();
const deps: Deps = { store, launcher, clock: new ManualClock(), defaultBranch: 'main' };

function show(step: string, summary: PlanSummary): void {
  console.log(`\n▶ ${step}   (plan status: ${summary.status})`);
  console.table(summary.tasks.map((t) => ({
    task: t.key,
    status: t.status,
    depends_on: (t.depends_on as string[]).join(', ') || '-',
    starts_from: t.base_branch ?? '',
    note: t.failure_reason ?? '',
  })));
}

async function summary(planId: string): Promise<PlanSummary> {
  return ((await getPlan(deps, OWNER, planId)).body as { data: PlanSummary }).data;
}

async function finish(planId: string, key: string, overrides: Partial<TaskFinishedEvent> = {}): Promise<void> {
  const row = (await store.listRows(planId)).find((r) => r.key === key)!;
  await handleEvent(deps, {
    type: 'task_finished',
    taskId: row.taskId!,
    status: 'COMPLETED',
    branchName: row.branchName!,
    prNumber: 100 + launcher.started.length,
    buildPassed: true,
    ...overrides,
  });
}

async function main(): Promise<void> {
  console.log('E1 demo: dependent coding tasks, run in order, each started exactly once.');

  // ── Happy path ──
  const res = await submitPlan(deps, OWNER, {
    repo: 'org/orders-service',
    title: 'Discount support',
    tasks: [
      { key: 'add-column', description: 'Add a discount_pct column to orders' },
      { key: 'add-endpoint', description: 'Add GET /orders/{id}/discount', depends_on: ['add-column'] },
      { key: 'add-docs', description: 'Document the discount field', depends_on: ['add-column'] },
      { key: 'add-tests', description: 'Integration tests for discounts', depends_on: ['add-endpoint', 'add-docs'] },
    ],
  });
  const planId = (res.body as { data: PlanSummary }).data.plan_id;
  show('Submitted. Only add-column has no dependencies, so only it starts.', await summary(planId));

  await finish(planId, 'add-column');
  show('add-column finished with a green PR. Both dependents start, stacked on its branch.', await summary(planId));

  await Promise.all([finish(planId, 'add-endpoint'), finish(planId, 'add-docs')]);
  show('Both finished at the same moment. add-tests starts ONCE, from main, merging both branches.', await summary(planId));

  await finish(planId, 'add-tests');
  show('All done.', await summary(planId));

  // ── Failure path ──
  const res2 = await submitPlan(deps, OWNER, {
    repo: 'org/orders-service',
    tasks: [
      { key: 'migrate-db', description: 'Migrate the orders table' },
      { key: 'backfill', description: 'Backfill discounts', depends_on: ['migrate-db'] },
      { key: 'report', description: 'Discount report', depends_on: ['backfill'] },
    ],
  });
  const planId2 = (res2.body as { data: PlanSummary }).data.plan_id;
  await finish(planId2, 'migrate-db', { buildPassed: false });
  show('Second plan: migrate-db opened a PR but its build is red. Its dependents are skipped, never started.', await summary(planId2));

  await retryTask(deps, OWNER, planId2, 'migrate-db');
  const lastCall = launcher.calls.at(-1)!;
  show(`A human retried migrate-db. It already had a PR, so the agent CONTINUES on it (${lastCall.op}), and its dependents wait again.`, await summary(planId2));

  console.log(`\nDistinct tasks started across both plans: ${launcher.started.length}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
