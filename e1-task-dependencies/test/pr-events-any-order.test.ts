/**
 * PR events and task events come from two independent sources (GitHub webhooks
 * and the task table's stream), so nothing guarantees which arrives first.
 * Whatever the order, the outcome must be the same.
 */
import { getPlan, retryTask } from '../src/plan-api';
import { handleEvent } from '../src/reconciler';
import { releaseUnblocked } from '../src/release';
import type { InMemoryPlanStore } from '../src/store';
import type { FinishOn } from '../src/types';
import { makeWorld, OWNER, REPO, YieldingStore } from './helpers';

const chain = [{ key: 'a' }, { key: 'b', depends_on: ['a'] }];

/** Start a two-task plan and return the world plus A's running task. */
async function aRunning(finishOn: FinishOn = 'pr_green', store?: InMemoryPlanStore) {
  const w = makeWorld(store);
  const plan = await w.submit(chain, { finishOn });
  const a = (await w.rows(plan.plan_id))['a']!;
  const prEvent = (merged: boolean) =>
    handleEvent(w.deps, { type: 'pr_closed', repo: REPO, branchName: a.branchName!, merged });
  return { w, planId: plan.plan_id, aTaskId: a.taskId!, prEvent };
}

describe('PR closed while the task is still running', () => {
  test('A fails at once and B is skipped; A\'s own late "finished" event changes nothing', async () => {
    const { w, planId, aTaskId, prEvent } = await aRunning();

    const closed = await prEvent(false);
    expect(closed).toMatchObject({ kind: 'applied', newStatus: 'failed', skipped: ['b'] });

    const late = await handleEvent(w.deps, w.finished(aTaskId)); // green build, but the PR is gone
    expect(late).toMatchObject({ kind: 'ignored' });

    const rows = await w.rows(planId);
    expect(rows['a']).toMatchObject({ status: 'failed', prState: 'closed' });
    expect(rows['b']?.status).toBe('skipped');
    expect(w.launcher.started).toHaveLength(1); // only A; B never started
  });

  test.each(['close first', 'finish first'] as const)(
    'finish_on=merged, %s: the same final state either way',
    async (order) => {
      const { w, planId, aTaskId, prEvent } = await aRunning('merged');
      if (order === 'close first') {
        await prEvent(false);
        await handleEvent(w.deps, w.finished(aTaskId));
      } else {
        await handleEvent(w.deps, w.finished(aTaskId));
        await prEvent(false);
      }
      const rows = await w.rows(planId);
      expect(rows['a']).toMatchObject({ status: 'failed', prState: 'closed' });
      expect(rows['b']?.status).toBe('skipped');
      expect(w.launcher.started).toHaveLength(1);
    },
  );

  test('the same close event delivered twice: the second changes nothing', async () => {
    const { w, planId, prEvent } = await aRunning();
    await prEvent(false);
    const before = await w.rows(planId);

    const second = await prEvent(false);

    expect(second).toMatchObject({ kind: 'ignored' });
    expect(await w.rows(planId)).toEqual(before);
  });
});

describe('PR merged while the task is still running (finish_on=merged)', () => {
  test('when A then finishes green, A succeeds and B starts from main; nothing waits for a merge that already happened', async () => {
    const { w, planId, aTaskId, prEvent } = await aRunning('merged');

    await prEvent(true);
    await handleEvent(w.deps, w.finished(aTaskId));

    const rows = await w.rows(planId);
    expect(rows['a']).toMatchObject({ status: 'succeeded', prState: 'merged' });
    expect(rows['b']).toMatchObject({ status: 'released', baseBranch: 'main' });
  });

  test.each([
    ['red', { buildPassed: false }],
    ['missing', { buildPassed: undefined }],
  ] as const)('a human merge counts as finished even with a %s build, and the plan carries a warning', async (_label, build) => {
    const { w, planId, aTaskId, prEvent } = await aRunning('merged');

    await prEvent(true);
    await handleEvent(w.deps, w.finished(aTaskId, build));

    const rows = await w.rows(planId);
    expect(rows['a']?.status).toBe('succeeded');
    expect(rows['b']?.status).toBe('released');
    const summary = (await getPlan(w.deps, OWNER, planId)).body as { data: { warnings: string[] } };
    expect(summary.data.warnings.join('\n')).toContain('"a" was merged by a human');
  });

  test('50 interleavings of "merged" and "finished": A always succeeds and B starts exactly once', async () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const { w, planId, aTaskId, prEvent } = await aRunning('merged', new YieldingStore(seed));

      await Promise.all([prEvent(true), handleEvent(w.deps, w.finished(aTaskId))]);

      const rows = await w.rows(planId);
      expect({ seed, a: rows['a']?.status, b: rows['b']?.status }).toEqual({ seed, a: 'succeeded', b: 'released' });
      expect(w.launcher.started.filter((s) => s.call.idempotencyKey.includes('_b_'))).toHaveLength(1);
    }
  });
});

describe('PR closed after the task already failed', () => {
  test('a retry starts a FRESH task; it never continues on the closed PR', async () => {
    const { w, planId, aTaskId } = await aRunning();
    await handleEvent(w.deps, w.finished(aTaskId, { buildPassed: false })); // A failed, its PR stays open
    const failedBranch = (await w.rows(planId))['a']!.branchName!;
    await handleEvent(w.deps, { type: 'pr_closed', repo: REPO, branchName: failedBranch, merged: false });

    await retryTask(w.deps, OWNER, planId, 'a');

    const last = w.launcher.calls[w.launcher.calls.length - 1]!;
    expect(last.op).toBe('create');
    const a = (await w.rows(planId))['a']!;
    expect(a.status).toBe('released');
    expect(a.branchName).not.toBe(failedBranch);
  });

  test('PR closed while a retry is WAITING to launch: the launch starts fresh, and the new task can still succeed', async () => {
    const { w, planId, aTaskId } = await aRunning();
    await handleEvent(w.deps, w.finished(aTaskId, { buildPassed: false })); // A failed, its PR stays open
    const oldBranch = (await w.rows(planId))['a']!.branchName!;
    let outage = true;
    w.launcher.respond = () => (outage ? { kind: 'transient_error', message: '503' } : undefined);
    await retryTask(w.deps, OWNER, planId, 'a'); // would continue on the PR, but the launch fails: A waits in `ready`
    expect((await w.rows(planId))['a']?.status).toBe('ready');

    await handleEvent(w.deps, { type: 'pr_closed', repo: REPO, branchName: oldBranch, merged: false });
    outage = false;
    await releaseUnblocked(w.deps, planId); // what the next reconcile or sweep does

    const last = w.launcher.calls[w.launcher.calls.length - 1]!;
    expect(last.op).toBe('create'); // fresh, not continued on the closed PR
    const a = (await w.rows(planId))['a']!;
    expect(a.branchName).not.toBe(oldBranch);
    expect(a.prState).toBeUndefined(); // the old PR's "closed" must not stick to the new task

    await handleEvent(w.deps, w.finished(a.taskId!)); // the new task finishes green
    const rows = await w.rows(planId);
    expect(rows['a']?.status).toBe('succeeded');
    expect(rows['b']?.status).toBe('released');
  });

  test('a close event for the OLD attempt\'s branch, arriving after the fresh retry, is ignored', async () => {
    const { w, planId, aTaskId } = await aRunning();
    await handleEvent(w.deps, w.finished(aTaskId, { buildPassed: false }));
    const oldBranch = (await w.rows(planId))['a']!.branchName!;
    const close = { type: 'pr_closed', repo: REPO, branchName: oldBranch, merged: false } as const;
    await handleEvent(w.deps, close);
    await retryTask(w.deps, OWNER, planId, 'a');

    const late = await handleEvent(w.deps, close); // redelivered webhook

    expect(late).toMatchObject({ kind: 'ignored' });
    expect((await w.rows(planId))['a']?.status).toBe('released');
  });
});
