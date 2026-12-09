import { getPlan } from '../src/plan-api';
import { handleEvent } from '../src/reconciler';
import { makeWorld, OWNER, REPO, YieldingStore } from './helpers';

describe('finish_on: pr_green (ABCA today)', () => {
  test('A finishes with a green PR → B starts STACKED on A\'s branch', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }]);

    const result = await w.finish(plan.plan_id, 'a');

    expect(result).toMatchObject({ kind: 'applied', newStatus: 'succeeded' });
    const rows = await w.rows(plan.plan_id);
    expect(rows['b']).toMatchObject({ status: 'released', baseBranch: rows['a']!.branchName });
  });

  test('a completed task with NO build result does not unblock its dependents', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }]);
    const aTask = (await w.rows(plan.plan_id))['a']!.taskId!;
    const { buildPassed: _omit, ...noBuild } = w.finished(aTask);

    await handleEvent(w.deps, noBuild);

    const rows = await w.rows(plan.plan_id);
    expect(rows['a']).toMatchObject({ status: 'failed', failureReason: expect.stringContaining('no build result') });
    expect(rows['b']?.status).toBe('skipped');
  });
});

describe('finish_on: merged', () => {
  test('green PR → A awaits a merge and B waits; merge → B starts from main (which now has A)', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }], { finishOn: 'merged' });

    await w.finish(plan.plan_id, 'a');
    let rows = await w.rows(plan.plan_id);
    expect(rows['a']?.status).toBe('awaiting_merge');
    expect(rows['b']?.status).toBe('blocked');

    await handleEvent(w.deps, { type: 'pr_closed', repo: REPO, branchName: rows['a']!.branchName!, merged: true });
    rows = await w.rows(plan.plan_id);
    expect(rows['a']?.status).toBe('succeeded');
    expect(rows['b']).toMatchObject({ status: 'released', baseBranch: 'main' });
  });

  test('PR closed WITHOUT merging → A failed, B skipped before it ever starts', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }], { finishOn: 'merged' });
    await w.finish(plan.plan_id, 'a');
    const aBranch = (await w.rows(plan.plan_id))['a']!.branchName!;

    await handleEvent(w.deps, { type: 'pr_closed', repo: REPO, branchName: aBranch, merged: false });

    const rows = await w.rows(plan.plan_id);
    expect(rows['a']).toMatchObject({ status: 'failed', prState: 'closed' });
    expect(rows['b']?.status).toBe('skipped');
    expect(w.launcher.started).toHaveLength(1);
  });
});

describe('abandoned AFTER it counted as finished (the gap in ABCA)', () => {
  test('pr_green: A\'s PR closed after B started → A failed, C skipped, and B is flagged for a human', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }, { key: 'c', depends_on: ['b'] }]);
    await w.finish(plan.plan_id, 'a'); // B starts on A's branch
    const aBranch = (await w.rows(plan.plan_id))['a']!.branchName!;

    const result = await handleEvent(w.deps, { type: 'pr_closed', repo: REPO, branchName: aBranch, merged: false });

    expect(result).toMatchObject({ kind: 'applied', newStatus: 'failed', alreadyStarted: ['b'], skipped: ['c'] });
    const summary = (await getPlan(w.deps, OWNER, plan.plan_id)).body as { data: { warnings: string[] } };
    expect(summary.data.warnings[0]).toContain('"b" already started on top of it');
  });
});

describe('fan-in and duplicate events', () => {
  test('diamond: B and C finish at the same moment → D starts exactly once, merging both branches', async () => {
    const w = makeWorld();
    const plan = await w.submit([
      { key: 'a' }, { key: 'b', depends_on: ['a'] }, { key: 'c', depends_on: ['a'] }, { key: 'd', depends_on: ['b', 'c'] },
    ]);
    await w.finish(plan.plan_id, 'a');
    const rows = await w.rows(plan.plan_id);
    // Two DIFFERENT events both legitimately try to start D. With the launcher's
    // idempotency switched off, only the claim stands between D and a double start.
    w.launcher.honourIdempotencyKey = false;
    w.launcher.delay = () => new Promise<void>((resolve) => setImmediate(resolve));

    await Promise.all([
      handleEvent(w.deps, w.finished(rows['b']!.taskId!)),
      handleEvent(w.deps, w.finished(rows['c']!.taskId!)),
    ]);

    const after = await w.rows(plan.plan_id);
    expect(after['d']).toMatchObject({
      status: 'released',
      baseBranch: 'main',
      mergeBranches: [after['b']!.branchName, after['c']!.branchName].sort(),
    });
    expect(w.launcher.started.filter((s) => s.call.idempotencyKey.includes('_d_'))).toHaveLength(1);
  });

  test('the same event delivered twice: the second delivery changes nothing', async () => {
    const w = makeWorld();
    const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }]);
    const event = w.finished((await w.rows(plan.plan_id))['a']!.taskId!);

    await handleEvent(w.deps, event);
    const second = await handleEvent(w.deps, event);

    expect(second).toMatchObject({ kind: 'ignored' });
    expect(w.launcher.started).toHaveLength(2); // a and b, once each
  });

  test('the same event delivered twice AT THE SAME TIME (50 interleavings): exactly one delivery is applied', async () => {
    // Sequential duplicates are stopped by a plain status read; concurrent ones
    // both pass that read, so only the conditional verdict write (guard 1) can stop them.
    for (let seed = 1; seed <= 50; seed += 1) {
      const w = makeWorld(new YieldingStore(seed));
      const plan = await w.submit([{ key: 'a' }, { key: 'b', depends_on: ['a'] }]);
      const event = w.finished((await w.rows(plan.plan_id))['a']!.taskId!);

      const results = await Promise.all([handleEvent(w.deps, event), handleEvent(w.deps, event)]);

      expect({ seed, applied: results.filter((r) => r.kind === 'applied').length }).toEqual({ seed, applied: 1 });
      expect(w.launcher.started).toHaveLength(2); // a and b, once each
    }
  });

  test('an event for a task that is not in any plan is ignored', async () => {
    const w = makeWorld();
    expect(await handleEvent(w.deps, w.finished('task-999'))).toMatchObject({ kind: 'ignored' });
  });
});
