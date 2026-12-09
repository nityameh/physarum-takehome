import { cancelPlan, getPlan, submitPlan } from '../src/plan-api';
import { makeWorld, OWNER, REPO } from './helpers';

const chain = [
  { key: 'add-column', description: 'Add discount_pct column to orders' },
  { key: 'add-endpoint', description: 'Add GET /orders/{id}/discount', depends_on: ['add-column'] },
];

describe('POST /v1/plans', () => {
  test('A→B: only A starts; B waits in blocked', async () => {
    const w = makeWorld();
    const plan = await w.submit(chain);

    expect(plan.status).toBe('running');
    const rows = await w.rows(plan.plan_id);
    expect(rows['add-column']).toMatchObject({ status: 'released', baseBranch: 'main' });
    expect(rows['add-endpoint']).toMatchObject({ status: 'blocked' });
    expect(w.launcher.started).toHaveLength(1);
  });

  test('every task receives the plan\'s shared context, so dependent tasks agree on contracts', async () => {
    const w = makeWorld();
    await submitPlan(w.deps, OWNER, { repo: REPO, title: 'Discount support', description: 'Use basis points.', tasks: chain });
    expect(w.launcher.calls[0]).toMatchObject({ description: expect.stringContaining('Use basis points.') });
  });

  test('a cycle is rejected with a 400 and NOTHING is stored or started', async () => {
    const w = makeWorld();
    const res = await submitPlan(w.deps, OWNER, {
      repo: REPO,
      tasks: [
        { key: 'a', description: 'a', depends_on: ['b'] },
        { key: 'b', description: 'b', depends_on: ['a'] },
      ],
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: 'INVALID_PLAN', message: expect.stringContaining('a → b → a') } });
    expect(await w.store.listActivePlanIds()).toEqual([]);
    expect(w.launcher.calls).toHaveLength(0);
  });

  test.each([
    ['no tasks', { repo: REPO, tasks: [] }],
    ['bad repo', { repo: 'not-a-repo', tasks: chain }],
    ['bad key', { repo: REPO, tasks: [{ key: 'Has_Underscore', description: 'x' }] }],
    ['missing description', { repo: REPO, tasks: [{ key: 'a' }] }],
    ['bad finish_on', { repo: REPO, finish_on: 'tests_green', tasks: chain }],
    ['too many tasks', { repo: REPO, tasks: Array.from({ length: 21 }, (_, i) => ({ key: `t${i}`, description: 'x' })) }],
  ])('shape error (%s) → 400 VALIDATION_ERROR', async (_name, body) => {
    const w = makeWorld();
    const res = await submitPlan(w.deps, OWNER, body);
    expect(res).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_ERROR' } } });
  });

  test('same Idempotency-Key + same plan → 200 replay, nothing new started', async () => {
    const w = makeWorld();
    const first = await submitPlan(w.deps, OWNER, { repo: REPO, tasks: chain }, 'key-1');
    const again = await submitPlan(w.deps, OWNER, { repo: REPO, tasks: [...chain].reverse() }, 'key-1');

    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.headers).toEqual({ 'Idempotent-Replay': 'true' });
    expect((again.body as { data: { plan_id: string } }).data.plan_id)
      .toBe((first.body as { data: { plan_id: string } }).data.plan_id);
    expect(w.launcher.started).toHaveLength(1);
  });

  test('same Idempotency-Key + DIFFERENT plan → 409; the running plan is unchanged', async () => {
    const w = makeWorld();
    const first = await submitPlan(w.deps, OWNER, { repo: REPO, tasks: chain }, 'key-1');
    const planId = (first.body as { data: { plan_id: string } }).data.plan_id;

    const reused = await submitPlan(w.deps, OWNER, {
      repo: REPO, tasks: [...chain, { key: 'extra', description: 'sneaked in', depends_on: ['add-column'] }],
    }, 'key-1');

    expect(reused).toMatchObject({ status: 409, body: { error: { code: 'IDEMPOTENCY_KEY_REUSED' } } });
    expect(Object.keys(await w.rows(planId)).sort()).toEqual(['add-column', 'add-endpoint']);
  });

  test('two users using the same Idempotency-Key get two separate plans', async () => {
    const w = makeWorld();
    const a = await submitPlan(w.deps, 'user-a', { repo: REPO, tasks: chain }, 'shared-key');
    const b = await submitPlan(w.deps, 'user-b', { repo: REPO, tasks: chain }, 'shared-key');
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(w.launcher.started).toHaveLength(2);
  });
});

describe('GET /v1/plans/{plan_id}', () => {
  test('the owner sees the plan; anyone else gets 404, not 403, so the plan\'s existence is not revealed', async () => {
    const w = makeWorld();
    const plan = await w.submit(chain);
    expect((await getPlan(w.deps, OWNER, plan.plan_id)).status).toBe(200);
    expect(await getPlan(w.deps, 'user-mallory', plan.plan_id)).toMatchObject({ status: 404, body: { error: { code: 'PLAN_NOT_FOUND' } } });
  });

  test('the overall status is derived from the rows: succeeded only when every task succeeded', async () => {
    const w = makeWorld();
    const plan = await w.submit(chain);
    await w.finish(plan.plan_id, 'add-column');
    await w.finish(plan.plan_id, 'add-endpoint');
    const res = await getPlan(w.deps, OWNER, plan.plan_id);
    expect(res.body).toMatchObject({ data: { status: 'succeeded', counts: { succeeded: 2 } } });
  });
});

describe('DELETE /v1/plans/{plan_id} (abandon)', () => {
  test('waiting tasks are skipped, and finishing the running task starts nothing new', async () => {
    const w = makeWorld();
    const plan = await w.submit([...chain, { key: 'add-tests', description: 't', depends_on: ['add-endpoint'] }]);

    const res = await cancelPlan(w.deps, OWNER, plan.plan_id);
    expect(res.status).toBe(200);
    let rows = await w.rows(plan.plan_id);
    expect(rows['add-endpoint']).toMatchObject({ status: 'skipped', failureReason: 'plan was cancelled' });
    expect(rows['add-column']?.status).toBe('released'); // running agents are the task layer's to stop

    await w.finish(plan.plan_id, 'add-column');
    rows = await w.rows(plan.plan_id);
    expect(rows['add-column']?.status).toBe('succeeded');
    expect(w.launcher.started).toHaveLength(1);
    expect((await getPlan(w.deps, OWNER, plan.plan_id)).body).toMatchObject({ data: { status: 'cancelled' } });
  });
});
