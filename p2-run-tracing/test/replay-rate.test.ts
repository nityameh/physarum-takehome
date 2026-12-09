import { FlakyModel, ScriptedCodingModel } from '../src/fakes';
import { runTask } from '../src/pipeline';
import { loadRecording, replay } from '../src/replay';
import { makeWorld, REQUEST, USER } from './helpers';

const OWNER = { user_id: USER, role: 'user' as const };

describe('levels 3 and 4: re-run, then change one thing', () => {
  test('a stale memory record: the wrong answer reproduces 5 of 5, and goes away 5 of 5 when only that record is removed', async () => {
    const w = makeWorld();
    const result = await runTask(w.deps, REQUEST);
    expect(result.answer).toBe('Added GET /v1/health in src/routes/health.ts'); // wrong: the code says /v2
    const rec = await loadRecording(w.events, result.task_id);

    const same = await replay(w.replayDeps(), rec, { caller: OWNER, runs: 5 });
    expect(same).toMatchObject({ level: 3, runs: 5, reproduced: 5 });

    const without = await replay(w.replayDeps(), rec, { caller: OWNER, runs: 5, change: { dropMemoryRecordIds: [w.staleMemoryId] } });
    expect(without).toMatchObject({ level: 4, runs: 5, reproduced: 0 });
    expect(new Set(without.answers)).toEqual(new Set(['Added GET /v2/health in src/routes/health.ts']));
  });

  test('sampling noise shows up as a rate, not a yes/no', async () => {
    const w = makeWorld();
    const { task_id } = await runTask(w.deps, REQUEST);

    // The second of five replays answers differently, as a real model sometimes does.
    const flaky = new FlakyModel(new ScriptedCodingModel(), new Set([2]));
    const report = await replay(w.replayDeps(flaky), await loadRecording(w.events, task_id), { caller: OWNER, runs: 5 });

    expect(report.reproduced).toBe(4);
    expect(report.outcomes).toEqual(['reproduced', 'different', 'reproduced', 'reproduced', 'reproduced']);
  });

  test('a counterfactual can swap the model id; the replay records which model it used', async () => {
    const w = makeWorld();
    const { task_id } = await runTask(w.deps, REQUEST);
    await replay(w.replayDeps(), await loadRecording(w.events, task_id), { caller: OWNER, runs: 1, change: { modelId: 'global.anthropic.claude-sonnet-5-5' } });

    const replayAgent = w.events.byReplayOf(task_id).find((r) => r.hop === 'agent')!;
    expect(replayAgent.versions?.['model_id']).toBe('global.anthropic.claude-sonnet-5-5');
    expect(replayAgent.details?.['level']).toBe(4);
  });
});
