/**
 * Scale and latency. Not one of the three tests (those are about correctness),
 * but they back the "scale" point of the critique with numbers.
 *
 * "Rows read" counts rows the scan loads through each design's storage interface.
 * E1's `listActivePlanIds` is a stand-in: the in-memory store walks a map, and in
 * DynamoDB it would be a query on a sparse "active plans" index, so finished
 * plans are never read. That assumption is stated, not hidden.
 */

import { FakeLauncher, FakeTaskStatus, ManualClock } from '../../e1-task-dependencies/src/fakes';
import { submitPlan } from '../../e1-task-dependencies/src/plan-api';
import { handleEvent } from '../../e1-task-dependencies/src/reconciler';
import { InMemoryPlanStore } from '../../e1-task-dependencies/src/store';
import { sweep } from '../../e1-task-dependencies/src/sweep';
import type { PlanTaskRow } from '../../e1-task-dependencies/src/types';
import { e1Scheduler, GREEN, naiveScheduler, OWNER, REPO, startsOf } from '../src/harness';

/** Adds `count` finished tasks to the naive table: history from earlier work. */
async function naiveWithHistory(count: number) {
  const s = naiveScheduler();
  await s.table.insert(Array.from({ length: count }, (_, i) => ({
    id: `old-${i}`, repo: REPO, description: `old ${i}`, dependsOn: [], status: 'COMPLETED' as const,
  })));
  await s.submit([{ key: 'a' }, { key: 'b', dependsOn: ['a'] }]);
  return s;
}

/** Counts rows loaded through `listRows`. */
class CountingStore extends InMemoryPlanStore {
  rowsRead = 0;
  override async listRows(planId: string): Promise<PlanTaskRow[]> {
    const rows = await super.listRows(planId);
    this.rowsRead += rows.length;
    return rows;
  }
}

describe('scale: what one scan reads', () => {
  test.each([100, 1_000, 10_000])('naive: with %i finished tasks in history, ONE scan reads every one of them', async (history) => {
    const s = await naiveWithHistory(history);
    s.table.rowsRead = 0;
    await s.scan();
    expect(s.table.rowsRead).toBe(history + 2); // grows with history, forever
  });

  test('e1: with 1,000 finished plans in history, one sweep reads only the active plan\'s rows', async () => {
    const store = new CountingStore();
    const launcher = new FakeLauncher();
    const deps = { store, launcher, clock: new ManualClock(), defaultBranch: 'main' };
    const submit = (tasks: { key: string; depends_on?: string[] }[]) =>
      submitPlan(deps, OWNER, { repo: REPO, tasks: tasks.map((t) => ({ description: `Do ${t.key}.`, ...t })) });

    // History: 1,000 one-task plans, each started and finished through E1 itself.
    for (let i = 0; i < 1_000; i++) {
      await submit([{ key: `old-${i}` }]);
      const taskId = launcher.started[launcher.started.length - 1]!.taskId;
      await handleEvent(deps, {
        type: 'task_finished', taskId, status: 'COMPLETED', branchName: `bgagent/${taskId}/work`, prNumber: i + 1, buildPassed: true,
      });
    }
    // One active plan: A running, B waiting.
    await submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }]);
    expect(await store.listActivePlanIds()).toHaveLength(1);

    store.rowsRead = 0;
    await sweep({ ...deps, taskStatus: new FakeTaskStatus(), claimTimeoutMs: 5 * 60_000 });
    // The active plan has 2 rows; the sweep reads them, then its release step reads them again.
    expect(store.rowsRead).toBe(4); // flat: the same with 10 or 10,000 finished plans
  });
});

describe('latency: how long B waits after A finishes', () => {
  test('naive: B starts only at the next tick (up to 60 s later); until then nothing happens', async () => {
    const s = await naiveWithHistory(0);
    await s.scan();
    await s.taskEnds('a', GREEN);
    expect(startsOf(s, 'b')).toBe(0); // A is done; B waits for the clock
    await s.scan();
    expect(startsOf(s, 'b')).toBe(1);
  });

  test('e1: the "A finished" event starts B immediately, with no scan at all', async () => {
    const s = e1Scheduler();
    await s.submit([{ key: 'a' }, { key: 'b', dependsOn: ['a'] }]);
    const a = (await s.store.listRows((await s.store.listActivePlanIds())[0]!)).find((r) => r.key === 'a')!;
    await handleEvent({ store: s.store, launcher: s.launcher, clock: new ManualClock() }, {
      type: 'task_finished', taskId: a.taskId!, status: 'COMPLETED', branchName: a.branchName!, prNumber: 1, buildPassed: true,
    });
    expect(startsOf(s, 'b')).toBe(1);
  });
});
