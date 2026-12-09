import { orchestrate, runAgent, runTask, submitTask } from '../src/pipeline';
import { formatTraceparent, parseTraceparent } from '../src/trace-context';
import { makeWorld, REQUEST } from './helpers';

describe('one trace from the API to the PR', () => {
  test('every hop of a task shares one trace_id, and that id is on the task row', async () => {
    const w = makeWorld();
    const result = await runTask(w.deps, REQUEST);

    const records = await w.events.listByTask(result.task_id);
    const task = await w.tasks.get(result.task_id);
    expect(new Set(records.map((r) => r.trace_id))).toEqual(new Set([task!.trace_id]));
    expect(new Set(records.map((r) => r.hop))).toEqual(
      new Set(['api', 'orchestrator', 'hydration', 'compute', 'agent', 'model_turn', 'tool_call', 'verify', 'memory_write', 'run_end', 'notify']),
    );
  });

  test('the spans form one tree: a single root, and every parent exists', async () => {
    const w = makeWorld();
    const result = await runTask(w.deps, REQUEST);
    const records = await w.events.listByTask(result.task_id);
    const spans = new Set(records.map((r) => r.span_id));

    const roots = records.filter((r) => r.parent_span_id === null);
    expect(roots.map((r) => r.hop)).toEqual(['api']);
    for (const r of records) if (r.parent_span_id) expect(spans.has(r.parent_span_id)).toBe(true);
    // The tool call hangs under the model turn that asked for it.
    const tool = records.find((r) => r.hop === 'tool_call')!;
    expect(records.find((r) => r.span_id === tool.parent_span_id)?.hop).toBe('model_turn');
  });

  test('a stage that loses trace_context starts a new trace and logs a warning (the gap in ABCA today)', async () => {
    const w = makeWorld();
    const orchPayload = await submitTask(w.deps, REQUEST);
    const computePayload = await orchestrate(w.deps, orchPayload);
    // What ABCA's AgentCore invoke sends today: no trace context (agentcore-strategy.ts:57-64).
    const { trace_context: _dropped, ...withoutTrace } = computePayload;
    await runAgent(w.deps, withoutTrace);

    const records = await w.events.listByTask(computePayload.task_id);
    const apiTrace = records.find((r) => r.hop === 'api')!.trace_id;
    const agent = records.find((r) => r.hop === 'agent')!;
    expect(agent.trace_id).not.toBe(apiTrace); // the path is split in two
    expect(agent.details?.['trace_continued']).toBe(false);
    expect(w.logger.warnings).toEqual([
      expect.objectContaining({ message: expect.stringContaining('trace context missing'), fields: expect.objectContaining({ hop: 'agent' }) }),
    ]);
  });

  test('a traceparent sent by the client is continued, not replaced', async () => {
    const w = makeWorld();
    const clientTrace = '0af7651916cd43dd8448eb211c80319c';
    const payload = await submitTask(w.deps, { ...REQUEST, traceparent: `00-${clientTrace}-b7ad6b7169203331-01` });
    expect((await w.tasks.get(payload.task_id))!.trace_id).toBe(clientTrace);
    expect(w.logger.warnings).toEqual([]);
  });

  test.each([
    ['empty', ''],
    ['wrong version', '01-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'],
    ['short trace id', '00-0af7651916cd43dd-b7ad6b7169203331-01'],
    ['upper case', '00-0AF7651916CD43DD8448EB211C80319C-B7AD6B7169203331-01'],
    ['all-zero trace id', '00-00000000000000000000000000000000-b7ad6b7169203331-01'],
    ['all-zero span id', '00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01'],
  ])('a malformed traceparent (%s) is rejected', (_name, header) => {
    expect(parseTraceparent(header)).toBeNull();
  });

  test('format and parse round-trip', () => {
    const ctx = { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331' };
    expect(parseTraceparent(formatTraceparent(ctx))).toEqual(ctx);
  });
});
