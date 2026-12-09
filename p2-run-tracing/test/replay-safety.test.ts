import { WanderingModel } from '../src/fakes';
import { runTask, shouldFanOut } from '../src/pipeline';
import type { Model } from '../src/ports';
import { loadRecording, replay, ReplayError } from '../src/replay';
import type { ModelRequest, ModelResponse } from '../src/types';
import { makeWorld, REQUEST, USER } from './helpers';

const OWNER = { user_id: USER, role: 'user' as const };

/** A model whose run writes a file, so we can check a replay never writes it again. */
class WritingModel implements Model {
  async complete(req: ModelRequest): Promise<ModelResponse> {
    const usage = { input_tokens: 50, output_tokens: 10 };
    if (!req.messages.some((m) => m.role === 'tool')) {
      return { text: 'Writing the route.', tool_call: { name: 'write_file', input: JSON.stringify({ path: 'src/routes/health.ts', content: 'GET /v2/health' }) }, usage };
    }
    return { text: 'Added GET /v2/health', usage };
  }
}

describe('a replay cannot change anything outside itself', () => {
  test('replaying a run that opened a PR, wrote memory and notified Slack does none of those again', async () => {
    const w = makeWorld();
    const { task_id } = await runTask(w.deps, REQUEST);
    const before = { prs: w.github.prs.length, memoryWrites: w.memory.writes, sent: w.fanout.sent.length, toolCalls: w.repoTools.calls.length };

    const report = await replay(w.replayDeps(), await loadRecording(w.events, task_id), { caller: OWNER, runs: 5 });

    expect(report.runs).toBe(5);
    expect({ prs: w.github.prs.length, memoryWrites: w.memory.writes, sent: w.fanout.sent.length, toolCalls: w.repoTools.calls.length }).toEqual(before);
    // Every record the replay wrote is tagged, so the fan-out filter skips it.
    const replayRecords = w.events.byReplayOf(task_id);
    expect(replayRecords.length).toBeGreaterThan(0);
    expect(replayRecords.every((r) => !shouldFanOut(r))).toBe(true);
    // ...and replay records never mix into the original task's history.
    expect((await w.events.listByTask(task_id)).every((r) => r.replay_of === undefined)).toBe(true);
  });

  test('a recorded write tool returns its recorded output and writes nothing', async () => {
    const w = makeWorld({ model: new WritingModel() });
    const { task_id } = await runTask(w.deps, REQUEST);
    expect(w.repoTools.files.get('src/routes/health.ts')).toBe('GET /v2/health');
    w.repoTools.files.delete('src/routes/health.ts'); // undo the original run's write

    const report = await replay(w.replayDeps(), await loadRecording(w.events, task_id), { caller: OWNER, runs: 3 });

    expect(report.reproduced).toBe(3);
    expect(w.repoTools.files.has('src/routes/health.ts')).toBe(false);
  });

  test('a tool call that is not in the recording stops the replay instead of calling the real tool', async () => {
    const w = makeWorld();
    const { task_id } = await runTask(w.deps, REQUEST);
    const callsBefore = w.repoTools.calls.length;

    const report = await replay(w.replayDeps(new WanderingModel()), await loadRecording(w.events, task_id), { caller: OWNER });

    expect(report.outcomes).toEqual(['diverged']);
    expect(report.diverged).toContain('not in the recording');
    expect(w.repoTools.calls.length).toBe(callsBefore);
  });

  test('only the owner or an operator can replay a task', async () => {
    const w = makeWorld();
    const { task_id } = await runTask(w.deps, REQUEST);
    const rec = await loadRecording(w.events, task_id);

    await expect(replay(w.replayDeps(), rec, { caller: { user_id: 'user-mallory', role: 'user' } })).rejects.toMatchObject({ kind: 'forbidden' });
    await expect(replay(w.replayDeps(), rec, { caller: { user_id: 'oncall-1', role: 'operator' }, runs: 1 })).resolves.toMatchObject({ runs: 1 });
  });

  test('each run stops at the cost cap (original cost x 1.5 by default)', async () => {
    const w = makeWorld();
    const { task_id } = await runTask(w.deps, REQUEST);
    const expensive: Model = {
      complete: async (req) => {
        const res = await w.model.complete(req);
        return { ...res, usage: { input_tokens: res.usage.input_tokens * 100, output_tokens: res.usage.output_tokens * 100 } };
      },
    };

    const report = await replay(w.replayDeps(expensive), await loadRecording(w.events, task_id), { caller: OWNER, runs: 2 });

    expect(report.outcomes).toEqual(['budget', 'budget']);
  });

  test('ReplayError carries a kind the caller can act on', () => {
    expect(new ReplayError('missing_recording', 'x')).toMatchObject({ kind: 'missing_recording', name: 'ReplayError' });
  });
});
