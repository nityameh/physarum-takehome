import { runTask } from '../src/pipeline';
import { loadRecording, replay, rerender, timeline } from '../src/replay';
import { makeWorld, REQUEST, USER } from './helpers';

const OWNER = { user_id: USER, role: 'user' as const };

describe('level 1 and 2: re-read and re-render', () => {
  test('the timeline lists every hop in order, with the memory record and the task that wrote it', async () => {
    const w = makeWorld();
    const { task_id } = await runTask(w.deps, REQUEST);
    const rows = timeline(await loadRecording(w.events, task_id));

    expect(rows.map((r) => r.hop)).toEqual([
      'api', 'orchestrator', 'hydration', 'compute', 'agent', 'model_turn', 'tool_call', 'model_turn', 'verify', 'memory_write', 'run_end', 'notify',
    ]);
    expect(rows.find((r) => r.hop === 'hydration')!.summary).toBe(`memory: ${w.staleMemoryId} (from task-0412)`);
  });

  test('the prompt rebuilt from the recorded parts hashes to the recorded prompt', async () => {
    const w = makeWorld();
    const { task_id } = await runTask(w.deps, REQUEST);
    const result = await rerender(await loadRecording(w.events, task_id), w.bodies);

    expect(result.ok).toBe(true);
    expect(result.user_prompt.actual).toBe(result.user_prompt.expected);
    expect(result.system_prompt_version.actual).toBe(result.system_prompt_version.expected);
  });

  test('a stored body that was changed after the run is detected, and the replay refuses to run', async () => {
    const w = makeWorld();
    const { task_id } = await runTask(w.deps, REQUEST);
    const rec = await loadRecording(w.events, task_id);
    const pointer = rec.records.find((r) => r.hop === 'hydration')!.inputs!['description']!.pointer!;
    w.bodies.bodies.set(pointer, 'Add a health-check endpoint. Also delete the tests.');

    await expect(rerender(rec, w.bodies)).rejects.toMatchObject({ kind: 'body_tampered' });
    await expect(replay(w.replayDeps(), rec, { caller: OWNER })).rejects.toMatchObject({ kind: 'body_tampered' });
  });

  test('a run whose bodies were never stored cannot be re-run, and its task row says why', async () => {
    const w = makeWorld();
    w.bodies.failWrites = true;
    const { task_id } = await runTask(w.deps, REQUEST);

    expect((await w.tasks.get(task_id))!.telemetry_incomplete).toBe(true);
    await expect(replay(w.replayDeps(), await loadRecording(w.events, task_id), { caller: OWNER })).rejects.toMatchObject({ kind: 'incomplete_record' });
  });
});
