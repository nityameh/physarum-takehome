import { runTask } from '../src/pipeline';
import { makeWorld, REQUEST } from './helpers';

describe('telemetry fails open, and says so', () => {
  test('the event store is down for the whole run: the task still completes and is marked telemetry_incomplete', async () => {
    const w = makeWorld();
    w.events.failNextWrites = Infinity;

    const result = await runTask(w.deps, REQUEST);
    const task = await w.tasks.get(result.task_id);

    expect(task).toMatchObject({ status: 'COMPLETED', telemetry_incomplete: true });
    expect(result.pr_url).not.toBeNull();
    expect(w.fanout.sent).toHaveLength(1); // the user is still notified: notify does not read back from the store
    expect(w.events.records).toEqual([]);
    expect(w.logger.warnings.filter((x) => x.message.includes('disabled'))).not.toHaveLength(0);
  });

  test('a short burst of failures does not trip the breaker; later records are still written', async () => {
    const w = makeWorld();
    w.events.failNextWrites = 2; // the API hop and the orchestrator hop fail; the breaker needs 3 in a row

    const result = await runTask(w.deps, REQUEST);
    const hops = (await w.events.listByTask(result.task_id)).map((r) => r.hop);

    expect(hops).not.toContain('api');
    expect(hops).toContain('run_end');
    expect((await w.tasks.get(result.task_id))!.telemetry_incomplete).toBe(true);
    expect(w.logger.warnings.some((x) => x.message.includes('disabled'))).toBe(false);
  });

  test('a healthy run is not marked incomplete', async () => {
    const w = makeWorld();
    const result = await runTask(w.deps, REQUEST);
    expect((await w.tasks.get(result.task_id))!.telemetry_incomplete).toBeUndefined();
  });

  test('bodies are stored under the owner prefix, and the event keeps only hash, size and pointer', async () => {
    const w = makeWorld();
    const result = await runTask(w.deps, REQUEST);
    const hyd = (await w.events.listByTask(result.task_id)).find((r) => r.hop === 'hydration')!;
    const ref = hyd.inputs!['user_prompt']!;

    expect(ref.pointer).toMatch(new RegExp(`^s3://traces/${REQUEST.user_id}/${result.task_id}/`));
    expect(Object.keys(ref).sort()).toEqual(['bytes', 'pointer', 'sha256']);
    expect(JSON.stringify(hyd)).not.toContain('health-check endpoint'); // the prompt text is not in the event
  });
});
