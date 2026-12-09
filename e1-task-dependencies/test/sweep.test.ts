import { handleEvent } from '../src/reconciler';
import { sweep } from '../src/sweep';
import type { SweepDeps } from '../src/sweep';
import { makeWorld } from './helpers';

const FIVE_MINUTES = 5 * 60_000;

function sweepDeps(w: ReturnType<typeof makeWorld>): SweepDeps {
  return { ...w.deps, taskStatus: w.taskStatus, claimTimeoutMs: FIVE_MINUTES };
}

describe('sweep (backstop for lost events)', () => {
  test('lost event: A finished but no event arrived → the sweep applies it and starts B', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }]);
    const aTask = (await w.rows(plan.plan_id))['a']!.taskId!;
    w.taskStatus.states.set(aTask, w.finished(aTask)); // TaskTable says done; the stream event was lost

    const report = await sweep(sweepDeps(w));

    expect(report.recoveredFinishes).toEqual([`${plan.plan_id}/a`]);
    expect((await w.rows(plan.plan_id))['b']?.status).toBe('released');
  });

  test('a task that is still running is left alone', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }]);
    w.taskStatus.states.set((await w.rows(plan.plan_id))['a']!.taskId!, 'running');

    const report = await sweep(sweepDeps(w));

    expect(report.recoveredFinishes).toEqual([]);
    expect((await w.rows(plan.plan_id))['b']?.status).toBe('blocked');
  });

  test('crash between claim and settle: an old claim is rolled back and released again, once', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }]);
    // Simulate the crash: the row is claimed, but whoever claimed it died.
    await w.store.updateIf(plan.plan_id, 'a', ['released'], {
      status: 'releasing', taskId: undefined, claimedAt: w.clock.now().toISOString(),
    });

    w.clock.advance(FIVE_MINUTES - 1);
    expect((await sweep(sweepDeps(w))).rolledBackClaims).toEqual([]); // too young: maybe still working

    w.clock.advance(2);
    const report = await sweep(sweepDeps(w));
    expect(report.rolledBackClaims).toEqual([`${plan.plan_id}/a`]);
    // The re-release uses the same idempotency key, so the launcher returns the
    // task the crashed releaser had already created: still only one task.
    expect((await w.rows(plan.plan_id))['a']?.status).toBe('released');
    expect(w.launcher.started).toHaveLength(1);
  });

  test('a transient launch failure is retried by the next sweep', async () => {
    const w = makeWorld();
    let failures = 1;
    w.launcher.respond = () => (failures-- > 0 ? { kind: 'transient_error', message: '503' } : undefined);
    const plan = await w.submit([{ key: 'a' }]);
    expect((await w.rows(plan.plan_id))['a']?.status).toBe('ready');

    await sweep(sweepDeps(w));

    expect((await w.rows(plan.plan_id))['a']?.status).toBe('released');
  });

  test('sweep and reconciler racing on the same finished task still start B exactly once', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }]);
    const aTask = (await w.rows(plan.plan_id))['a']!.taskId!;
    w.taskStatus.states.set(aTask, w.finished(aTask));
    w.launcher.honourIdempotencyKey = false;

    await Promise.all([sweep(sweepDeps(w)), handleEvent(w.deps, w.finished(aTask)), sweep(sweepDeps(w))]);

    expect(w.launcher.started.filter((s) => s.call.idempotencyKey.includes('_b_'))).toHaveLength(1);
  });
});
