import { retryTask } from '../src/plan-api';
import { handleEvent } from '../src/reconciler';
import { makeWorld, OWNER, REPO } from './helpers';

const chain = [{ key: 'a' }, { key: 'b', depends_on: ['a'] }, { key: 'c', depends_on: ['b'] }];

describe('when A fails', () => {
  test.each(['FAILED', 'TIMED_OUT', 'CANCELLED'] as const)('A ends %s → B and C are skipped and never started', async (status) => {
    const w = makeWorld();
    const plan = await w.submit(chain);

    await w.finish(plan.plan_id, 'a', { status });

    const rows = await w.rows(plan.plan_id);
    expect(rows['a']?.status).toBe('failed');
    expect(rows['b']).toMatchObject({ status: 'skipped', failureReason: 'not started: dependency "a" failed' });
    expect(rows['c']?.status).toBe('skipped');
    expect(w.launcher.started).toHaveLength(1);
  });

  test('in a diamond, only the failed branch\'s dependents are skipped; the other branch keeps going', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'b' }, { key: 'c' }, { key: 'd', depends_on: ['b', 'c'] }, { key: 'e', depends_on: ['c'] }]);

    await w.finish(plan.plan_id, 'b', { status: 'FAILED' });
    await w.finish(plan.plan_id, 'c');

    const rows = await w.rows(plan.plan_id);
    expect(rows['d']?.status).toBe('skipped');
    expect(rows['e']?.status).toBe('released');
  });
});

describe('when a task cannot even be created', () => {
  test('permanent error (e.g. content policy) → failed, dependents skipped, no endless retry', async () => {
    const w = makeWorld();
    w.launcher.respond = () => ({ kind: 'permanent_error', message: 'blocked by content policy' });

    const plan = await w.submit(chain);

    const rows = await w.rows(plan.plan_id);
    expect(rows['a']).toMatchObject({ status: 'failed', failureReason: 'could not start: blocked by content policy' });
    expect(rows['b']?.status).toBe('skipped');
  });

  test('transient error (e.g. 5xx or a thrown error) → back to ready, so the next reconcile or sweep retries', async () => {
    const w = makeWorld();
    w.launcher.respond = () => { throw new Error('throttled'); };

    const plan = await w.submit(chain);

    expect((await w.rows(plan.plan_id))['a']).toMatchObject({ status: 'ready' });
    expect((await w.rows(plan.plan_id))['a']?.claimedAt).toBeUndefined();
  });
});

describe('retry: continue on the PR, or start fresh', () => {
  test('a failed task WITH a PR is continued on that PR (same branch), not restarted', async () => {
    const w = makeWorld();
    const plan = await w.submit(chain);
    await w.finish(plan.plan_id, 'a', { buildPassed: false }); // PR opened, build red
    const failed = (await w.rows(plan.plan_id))['a']!;

    const res = await retryTask(w.deps, OWNER, plan.plan_id, 'a');

    expect(res.status).toBe(200);
    const lastCall = w.launcher.calls.at(-1)!;
    expect(lastCall).toMatchObject({ op: 'continue', branchName: failed.branchName, prNumber: failed.prNumber });
    const rows = await w.rows(plan.plan_id);
    expect(rows['a']).toMatchObject({ status: 'released', attempt: 1, branchName: failed.branchName });
    expect(rows['b']?.status).toBe('blocked'); // un-skipped, waits for a again
  });

  test('a failed task with NO PR starts fresh with a new idempotency key (no replay of the dead task)', async () => {
    const w = makeWorld();
    const plan = await w.submit(chain);
    await w.finish(plan.plan_id, 'a', { status: 'FAILED', prNumber: undefined });

    await retryTask(w.deps, OWNER, plan.plan_id, 'a');

    const creates = w.launcher.calls.filter((c) => c.op === 'create' && c.idempotencyKey.includes('_a_'));
    expect(creates.map((c) => c.idempotencyKey.split('_').at(-1))).toEqual(['a0', 'a1']);
    expect(w.launcher.started).toHaveLength(2);
  });

  test('a task whose PR was CLOSED is restarted fresh, never continued on the closed PR', async () => {
    const w = makeWorld();
    const plan = await w.submit(chain, { finishOn: 'merged' });
    await w.finish(plan.plan_id, 'a');
    const aBranch = (await w.rows(plan.plan_id))['a']!.branchName!;
    await handleEvent(w.deps, { type: 'pr_closed', repo: REPO, branchName: aBranch, merged: false });

    await retryTask(w.deps, OWNER, plan.plan_id, 'a');

    expect(w.launcher.calls.at(-1)).toMatchObject({ op: 'create' });
    expect((await w.rows(plan.plan_id))['a']?.branchName).not.toBe(aBranch);
  });

  test('retrying one failed task does not un-skip a dependent that also waits on ANOTHER failed task', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'x' }, { key: 'y' }, { key: 'z', depends_on: ['x', 'y'] }]);
    await w.finish(plan.plan_id, 'x', { status: 'FAILED' });
    await w.finish(plan.plan_id, 'y', { status: 'FAILED' });

    await retryTask(w.deps, OWNER, plan.plan_id, 'x');

    // z still needs y, which is still failed: un-skipping it would leave it blocked forever.
    expect((await w.rows(plan.plan_id))['z']?.status).toBe('skipped');
  });

  test('only a failed task can be retried', async () => {
    const w = makeWorld();
    const plan = await w.submit(chain);
    expect(await retryTask(w.deps, OWNER, plan.plan_id, 'b')).toMatchObject({ status: 409, body: { error: { code: 'NOT_RETRYABLE' } } });
    expect(await retryTask(w.deps, 'user-mallory', plan.plan_id, 'a')).toMatchObject({ status: 404 });
  });

  test('a late event from the OLD attempt is ignored after a retry', async () => {
    const w = makeWorld();
    const plan = await w.submit(chain);
    const oldTask = (await w.rows(plan.plan_id))['a']!.taskId!;
    await w.finish(plan.plan_id, 'a', { status: 'FAILED', prNumber: undefined });
    await retryTask(w.deps, OWNER, plan.plan_id, 'a');

    const late = await handleEvent(w.deps, w.finished(oldTask)); // the old task "succeeds" late

    expect(late).toMatchObject({ kind: 'ignored' });
    expect((await w.rows(plan.plan_id))['b']?.status).toBe('blocked');
  });
});
