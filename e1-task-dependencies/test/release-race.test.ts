/**
 * "How do you avoid starting B twice?"
 *
 * Streams deliver events at least once, reconcilers run in parallel, and the
 * sweep can run at the same time as the reconciler. Three guards, each tested
 * on its own (with the others removed where possible):
 *
 *   1. Event de-duplication: the first write for an event is conditional
 *      (`released → succeeded`), so a repeated delivery stops right there.
 *      Isolated by "the same event delivered twice" in reconciler.test.ts.
 *   2. The claim: `blocked|ready → releasing` is conditional, so when different
 *      events both try to start the same task, only one caller can.
 *      Isolated by "guard 2" below and the diamond test in reconciler.test.ts.
 *   3. The launcher's idempotency key: a backstop for a crash between claim and
 *      settle. Isolated by the stuck-claim test in sweep.test.ts.
 *
 * Each guard was checked by breaking it on purpose: the tests named here fail.
 */

import { releaseTask } from '../src/release';
import { handleEvent } from '../src/reconciler';
import type { Deps } from '../src/release';
import type { PlanRecord } from '../src/types';
import { makeWorld } from './helpers';

/** Lets every waiting caller run before continuing, so callers interleave. */
const yieldToOthers = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('exactly-once release', () => {
  test('guards 1+2 together: 20 concurrent deliveries of the same "A finished" event start B exactly once', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }]);
    const aTask = (await w.rows(plan.plan_id))['a']!.taskId!;

    // Make the launcher NOT idempotent, and slow: the claim alone must prevent
    // the duplicate. (ABCA's idempotency check is not atomic, see Update 1, F1.)
    w.launcher.honourIdempotencyKey = false;
    w.launcher.delay = yieldToOthers;

    const event = w.finished(aTask);
    await Promise.all(Array.from({ length: 20 }, () => handleEvent(w.deps, event)));

    const bStarts = w.launcher.started.filter((s) => s.call.idempotencyKey.includes('_b_'));
    expect(bStarts).toHaveLength(1);
    expect((await w.rows(plan.plan_id))['b']).toMatchObject({ status: 'released', taskId: bStarts[0]!.taskId });
  });

  test('guard 2: 20 concurrent releasers of the same ready task: one wins, 19 lose the claim', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }]);
    await w.finish(plan.plan_id, 'a'); // this already released b once...
    // ...so put b back to ready by hand to race fresh releasers on it.
    await w.store.updateIf(plan.plan_id, 'b', ['released'], { status: 'ready', taskId: undefined, attempt: 1 });
    w.launcher.honourIdempotencyKey = false;
    w.launcher.delay = yieldToOthers;
    const before = w.launcher.started.length;

    const record = (await w.store.getPlan(plan.plan_id)) as PlanRecord;
    const outcomes = await Promise.all(Array.from({ length: 20 }, () => releaseTask(w.deps, record, 'b')));

    expect(outcomes.filter((o) => o.kind === 'released')).toHaveLength(1);
    expect(outcomes.filter((o) => o.kind === 'lost_claim')).toHaveLength(19);
    expect(w.launcher.started.length - before).toBe(1);
  });

  test('for contrast: the naive "check status, then start" design starts B many times', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }]);
    await w.store.updateIf(plan.plan_id, 'a', ['released'], { status: 'succeeded' });
    w.launcher.honourIdempotencyKey = false;
    w.launcher.delay = yieldToOthers;

    // The pattern a scheduled "scan and start" function typically uses (see J1):
    // read the row, see it is waiting, start it, then write the new status.
    const naiveRelease = async (deps: Deps) => {
      const b = await deps.store.getRow(plan.plan_id, 'b');
      if (b?.status !== 'blocked') return;
      const res = await deps.launcher.create({
        repo: 'org/r', description: 'b', baseBranch: 'main', mergeBranches: [], idempotencyKey: 'k', ownerId: 'o',
      });
      if (res.kind === 'created') await deps.store.updateIf(plan.plan_id, 'b', ['blocked'], { status: 'released', taskId: res.taskId });
    };
    await Promise.all(Array.from({ length: 20 }, () => naiveRelease(w.deps)));

    const bStarts = w.launcher.started.filter((s) => s.call.description === 'b');
    expect(bStarts.length).toBeGreaterThan(1); // every caller saw "blocked" before anyone wrote
  });
});
