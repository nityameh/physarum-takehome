/**
 * A small ABCA: the same hops in the same order, each writing one HopRecord.
 *
 *   submitTask   → api                        (create-task-core.ts)
 *   orchestrate  → orchestrator, hydration,   (orchestrate-task.ts, context-hydration.ts,
 *                  compute                     memory.ts, agentcore-strategy.ts)
 *   runAgent     → agent, model_turn ×N,      (server.py, pipeline.py, runner.py, hooks.py,
 *                  tool_call ×N, verify,       post_hooks.py, memory.py, telemetry.py,
 *                  memory_write, run_end,      fanout-task-events.ts)
 *                  notify
 *
 * The three stages talk through JSON payloads, like ABCA's async Lambda invoke
 * and AgentCore invoke. The trace context rides in the payload as
 * `trace_context` (a W3C traceparent). That field is the whole fix for the
 * broken trace: drop it and the next stage starts a new trace and warns.
 */

import { loadMemoryWithProvenance } from './memory-provenance';
import type { Clock, EventStore, BodyStore, FanOut, GitHub, IdSource, Logger, MemoryStore, Model, TaskStore, ToolRunner } from './ports';
import { Recorder } from './recorder';
import { estimateTokens, renderUserPrompt } from './render';
import { continueOrStart, formatTraceparent } from './trace-context';
import type { TraceContext } from './trace-context';
import type { Cost, Message, ToolEffect, ToolSchema } from './types';
import { contentPromptVersion, labelPromptVersion, sha256Hex, toolSchemaVersion } from './versions';

export interface PipelineDeps {
  readonly events: EventStore;
  readonly bodies: BodyStore;
  readonly tasks: TaskStore;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly logger: Logger;
  readonly memory: MemoryStore;
  readonly model: Model;
  readonly tools: ToolRunner;
  readonly github: GitHub;
  readonly fanout: FanOut;
  readonly config: AgentConfig;
}

export interface AgentConfig {
  readonly modelId: string;
  readonly systemPrompt: string;
  /** The label ABCA hashes today ('system_prompt_v1'). Kept to show the gap. */
  readonly promptLabel: string;
  readonly toolSchemas: readonly ToolSchema[];
  readonly maxTurns: number;
  readonly build: { readonly agent_image_digest: string; readonly git_sha: string };
}

/** Which tools can change something outside the sandbox. Anything not listed is treated as a write. */
export const TOOL_EFFECTS: Readonly<Record<string, ToolEffect>> = {
  read_file: 'read',
  list_files: 'read',
  run_tests: 'read',
  write_file: 'write',
  git_push: 'write',
};

export function toolEffect(name: string): ToolEffect {
  return TOOL_EFFECTS[name] ?? 'write';
}

/** USD per token. Illustrative prices; the point is that cost is recorded per turn. */
const PRICES: Readonly<Record<string, { in: number; out: number }>> = {
  'global.anthropic.claude-opus-5-5': { in: 15e-6, out: 75e-6 },
  'global.anthropic.claude-sonnet-5-5': { in: 3e-6, out: 15e-6 },
};

export function priceUsd(modelId: string, usage: { input_tokens: number; output_tokens: number }): number {
  const p = PRICES[modelId] ?? { in: 3e-6, out: 15e-6 };
  return usage.input_tokens * p.in + usage.output_tokens * p.out;
}

// ─── Stage 1: API ──────────────────────────────────────────────────────────

export interface SubmitRequest {
  readonly user_id: string;
  readonly repo: string;
  readonly description: string;
  /** A traceparent from the client, if it sent one. */
  readonly traceparent?: string;
  readonly channel?: string;
}

export interface OrchestratorPayload {
  readonly task_id: string;
  readonly user_id: string;
  readonly repo: string;
  readonly description: string;
  readonly trace_context?: string;
}

export async function submitTask(deps: PipelineDeps, req: SubmitRequest): Promise<OrchestratorPayload> {
  const task_id = `task-${deps.ids.hex(6)}`;
  const incoming = continueOrStart(req.traceparent, { ids: deps.ids, logger: deps.logger, hop: 'api', taskId: task_id, isEdge: true });
  const rec = new Recorder(deps, { task_id, user_id: req.user_id, repo: req.repo });
  const { span, parentSpanId } = rec.child({ traceId: incoming.traceId, spanId: incoming.parentSpanId });

  // The trace id is stored on the task, so an investigator can go from a task to its trace.
  await deps.tasks.put({
    task_id,
    user_id: req.user_id,
    repo: req.repo,
    description: req.description,
    created_at: deps.clock.now().toISOString(),
    trace_id: span.traceId,
    status: 'SUBMITTED',
  });
  const body = await rec.body(span, 'request_body', JSON.stringify({ repo: req.repo, description: req.description }));
  await rec.record('api', span, parentSpanId, {
    ids: { request_id: `req-${deps.ids.hex(4)}`, channel: req.channel ?? 'cli' },
    inputs: { request_body: body },
    details: { admission: 'accepted' },
  });
  await syncIncomplete(deps, rec);
  return wire({ task_id, user_id: req.user_id, repo: req.repo, description: req.description, trace_context: formatTraceparent(span) });
}

// ─── Stage 2: orchestrator + hydration + compute start ─────────────────────

export interface ComputePayload {
  readonly task_id: string;
  readonly user_id: string;
  readonly repo: string;
  readonly user_prompt: string;
  readonly model_id: string;
  readonly trace_context?: string;
}

export async function orchestrate(deps: PipelineDeps, payload: OrchestratorPayload): Promise<ComputePayload> {
  const { task_id, user_id, repo, description } = payload;
  const incoming = continueOrStart(payload.trace_context, { ids: deps.ids, logger: deps.logger, hop: 'orchestrator', taskId: task_id, isEdge: false });
  const rec = new Recorder(deps, { task_id, user_id, repo });
  await deps.tasks.update(task_id, { status: 'RUNNING' });

  const orch = rec.child({ traceId: incoming.traceId, spanId: incoming.parentSpanId });
  await rec.record('orchestrator', orch.span, orch.parentSpanId, {
    details: { resolved: { model_id: deps.config.modelId, max_turns: deps.config.maxTurns, workflow: 'coding/new-task-v1' } },
  });

  // Hydration: the part ABCA records least about.
  const hyd = rec.child(orch.span);
  const memory = await loadMemoryWithProvenance(deps.memory, `repo:${repo}`, description);
  const userPrompt = renderUserPrompt(description, memory.records);
  const inputs = {
    description: await rec.body(hyd.span, 'description', description),
    memory: await rec.body(hyd.span, 'memory', JSON.stringify(memory.records)),
    user_prompt: await rec.body(hyd.span, 'user_prompt', userPrompt),
  };
  await rec.record('hydration', hyd.span, hyd.parentSpanId, {
    ids: { memory_record_ids: memory.used.map((m) => m.record_id).join(',') },
    inputs,
    details: {
      sources: ['task_description', ...(memory.used.length > 0 ? ['memory'] : [])],
      memory_used: memory.used,
      memory_rejected: memory.rejected,
      token_estimate: estimateTokens(userPrompt),
      truncated: false,
    },
  });

  const cmp = rec.child(orch.span);
  const session_id = `session-${deps.ids.hex(16)}`;
  await rec.record('compute', cmp.span, cmp.parentSpanId, { ids: { session_id, strategy: 'agentcore' } });
  await syncIncomplete(deps, rec);

  // The AgentCore invoke payload. ABCA sends no trace context here today (agentcore-strategy.ts:57-64).
  return wire({ task_id, user_id, repo, user_prompt: userPrompt, model_id: deps.config.modelId, trace_context: formatTraceparent(cmp.span) });
}

// ─── Stage 3: the agent ────────────────────────────────────────────────────

export interface AgentResult {
  readonly task_id: string;
  readonly answer: string;
  readonly pr_url: string | null;
  readonly cost: Cost;
  readonly turns: number;
  readonly stopped: LoopStop;
}

export async function runAgent(deps: PipelineDeps, payload: ComputePayload): Promise<AgentResult> {
  const { task_id, user_id, repo } = payload;
  const incoming = continueOrStart(payload.trace_context, { ids: deps.ids, logger: deps.logger, hop: 'agent', taskId: task_id, isEdge: false });
  const rec = new Recorder(deps, { task_id, user_id, repo });
  const cfg = deps.config;
  const agent = rec.child({ traceId: incoming.traceId, spanId: incoming.parentSpanId });

  const versions = {
    prompt_version: contentPromptVersion(cfg.systemPrompt),
    prompt_version_label: labelPromptVersion(cfg.promptLabel),
    model_id: payload.model_id,
    tool_schema_version: toolSchemaVersion(cfg.toolSchemas),
    agent_image_digest: cfg.build.agent_image_digest,
    git_sha: cfg.build.git_sha,
  };
  await rec.record('agent', agent.span, agent.parentSpanId, {
    inputs: { system_prompt: await rec.body(agent.span, 'system_prompt', cfg.systemPrompt) },
    versions,
    details: { trace_continued: incoming.continued },
  });

  const loop = await agentLoop(
    { model: deps.model, tools: deps.tools, rec, modelId: payload.model_id, maxTurns: cfg.maxTurns, clock: deps.clock },
    agent.span,
    cfg.systemPrompt,
    payload.user_prompt,
  );

  // Verify + deliver (post_hooks.py). Only a finished answer opens a PR.
  let pr_url: string | null = null;
  const ver = rec.child(agent.span);
  if (loop.stopped === 'end_turn') {
    pr_url = await deps.github.openPullRequest(repo, `bgagent/${task_id}`, loop.answer.slice(0, 60));
  }
  await rec.record('verify', ver.span, ver.parentSpanId, {
    ids: { branch: `bgagent/${task_id}`, ...(pr_url && { pr_url }) },
    details: { build_passed: true, lint_passed: true },
  });

  // Memory write (memory.py): provenance is kept on write, as ABCA already does.
  const mw = rec.child(agent.span);
  const episode = `Task ${task_id}: ${loop.answer}`;
  const record_id = await deps.memory.write(`repo:${repo}`, episode, task_id);
  await rec.record('memory_write', mw.span, mw.parentSpanId, { ids: { record_id }, details: { content_sha256: sha256Hex(episode) } });

  const end = rec.child(agent.span);
  const answerRef = await rec.body(end.span, 'answer', loop.answer);
  await rec.record('run_end', end.span, end.parentSpanId, {
    inputs: { answer: answerRef },
    cost: loop.cost,
    details: { turns: loop.turns, stopped: loop.stopped },
  });

  const status = loop.stopped === 'end_turn' ? 'COMPLETED' : 'FAILED';
  const terminal = rec.child(agent.span);
  const notifyRecord = await rec.record('notify', terminal.span, terminal.parentSpanId, { details: { status } });
  if (shouldFanOut(notifyRecord)) await deps.fanout.send('slack', notifyRecord);

  await deps.tasks.update(task_id, {
    status,
    finished_at: deps.clock.now().toISOString(),
    answer: loop.answer,
    ...(pr_url && { pr_url }),
    cost_usd: loop.cost.cost_usd,
    prompt_version: versions.prompt_version,
    prompt_version_label: versions.prompt_version_label,
    model_id: versions.model_id,
    agent_image_digest: versions.agent_image_digest,
    git_sha: versions.git_sha,
  });
  await syncIncomplete(deps, rec);
  return { task_id, answer: loop.answer, pr_url, cost: loop.cost, turns: loop.turns, stopped: loop.stopped };
}

/** All three stages, with the JSON hand-offs between them. */
export async function runTask(deps: PipelineDeps, req: SubmitRequest): Promise<AgentResult> {
  const orch = await submitTask(deps, req);
  const compute = await orchestrate(deps, orch);
  return runAgent(deps, compute);
}

// ─── The agent loop (shared with replay) ───────────────────────────────────

export type LoopStop = 'end_turn' | 'max_turns' | 'budget';

export interface LoopDeps {
  readonly model: Model;
  readonly tools: ToolRunner;
  readonly rec: Recorder;
  readonly modelId: string;
  readonly maxTurns: number;
  /** Stop once spend passes this. Used by replay; a live run's budget is enforced elsewhere in ABCA. */
  readonly costCapUsd?: number;
  readonly clock?: Clock;
}

export interface LoopResult {
  readonly answer: string;
  readonly cost: Cost;
  readonly turns: number;
  readonly stopped: LoopStop;
}

export async function agentLoop(d: LoopDeps, parent: TraceContext, system: string, userPrompt: string): Promise<LoopResult> {
  const messages: Message[] = [{ role: 'user', content: userPrompt }];
  let cost: Cost = { input_tokens: 0, output_tokens: 0, cost_usd: 0 };
  let answer = '';

  for (let turn = 1; turn <= d.maxTurns; turn += 1) {
    const t = d.rec.child(parent);
    const sent = await d.rec.body(t.span, 'messages', JSON.stringify(messages));
    const res = await d.model.complete({ model_id: d.modelId, system, messages });
    const turnCost: Cost = { ...res.usage, cost_usd: priceUsd(d.modelId, res.usage) };
    cost = {
      input_tokens: cost.input_tokens + turnCost.input_tokens,
      output_tokens: cost.output_tokens + turnCost.output_tokens,
      cost_usd: cost.cost_usd + turnCost.cost_usd,
    };
    await d.rec.record('model_turn', t.span, t.parentSpanId, {
      ids: { turn: String(turn) },
      inputs: { messages: sent },
      versions: { model_id: d.modelId },
      cost: turnCost,
      details: { stop_reason: res.tool_call ? 'tool_use' : 'end_turn', text_sha256: sha256Hex(res.text) },
    });
    messages.push({ role: 'assistant', content: res.text });

    if (d.costCapUsd !== undefined && cost.cost_usd > d.costCapUsd) {
      return { answer: res.text, cost, turns: turn, stopped: 'budget' };
    }
    if (!res.tool_call) {
      answer = res.text;
      return { answer, cost, turns: turn, stopped: 'end_turn' };
    }

    const call = d.rec.child(t.span);
    const started = d.clock?.now().getTime() ?? Date.now();
    const out = await d.tools.run(res.tool_call.name, res.tool_call.input);
    const latency = (d.clock?.now().getTime() ?? Date.now()) - started;
    await d.rec.record('tool_call', call.span, call.parentSpanId, {
      tool: {
        name: res.tool_call.name,
        input: await d.rec.body(call.span, 'tool_input', res.tool_call.input),
        output: await d.rec.body(call.span, 'tool_output', out.output),
        is_error: out.is_error,
        latency_ms: latency,
        effect: toolEffect(res.tool_call.name),
      },
    });
    messages.push({ role: 'tool', content: out.output, tool_name: res.tool_call.name });
  }
  return { answer, cost, turns: d.maxTurns, stopped: 'max_turns' };
}

// ─── Helpers ───────────────────────────────────────────────────────────────

/** Serialize and parse, like an async invoke: only plain JSON crosses a stage boundary. */
function wire<T>(payload: T): T {
  return JSON.parse(JSON.stringify(payload)) as T;
}

async function syncIncomplete(deps: PipelineDeps, rec: Recorder): Promise<void> {
  if (rec.incomplete) await deps.tasks.update(rec.base.task_id, { telemetry_incomplete: true });
}

/**
 * The fan-out filter (fanout-task-events.ts). Records written by a replay are
 * skipped, so a replay never posts to Slack, GitHub or email.
 */
export function shouldFanOut(record: { replay_of?: string }): boolean {
  return record.replay_of === undefined;
}
