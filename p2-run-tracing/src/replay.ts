/**
 * Replaying a failed run safely.
 *
 * ABCA's `bgagent replay` (cli/src/commands/replay.ts, get-task-replay.ts) is
 * level 1: it reads the stored record. This file adds levels 2-4.
 *
 *   1. re-read         timeline()          no side effects
 *   2. re-render       rerender()          no side effects; proves the record is complete
 *   3. re-run          replay()            model calls only; tools answered from the recording
 *   4. counterfactual  replay({change})    level 3 with ONE thing changed
 *
 * Why it cannot write anything:
 * - `replay()` is never given a GitHub client, a memory store, a fan-out
 *   client, or the real tools. Its only tool runner is `RecordedTools`, which
 *   serves recorded outputs. A tool call that is not in the recording fails
 *   the replay; it never falls through to a real tool. This holds for write
 *   tools too: a recorded `git_push` returns its recorded output and pushes nothing.
 * - Replay records carry `replay_of`, so the fan-out filter skips them
 *   (`shouldFanOut` in pipeline.ts).
 * - Each run has a cost cap: the original run's cost times a margin.
 */

import { agentLoop } from './pipeline';
import type { LoopStop } from './pipeline';
import type { BodyStore, Clock, EventStore, IdSource, Logger, Model, ToolRunner } from './ports';
import { Recorder } from './recorder';
import { renderUserPrompt } from './render';
import type { MemoryPart } from './render';
import { newSpanId, newTraceId } from './trace-context';
import type { BodyRef, HopRecord } from './types';
import { contentPromptVersion, sha256Hex } from './versions';

export type ReplayErrorKind = 'forbidden' | 'incomplete_record' | 'body_tampered' | 'missing_recording';

export class ReplayError extends Error {
  constructor(
    readonly kind: ReplayErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'ReplayError';
  }
}

// ─── Loading a recording ───────────────────────────────────────────────────

export interface Recording {
  readonly task_id: string;
  readonly user_id: string;
  readonly repo: string;
  readonly trace_id: string;
  readonly records: readonly HopRecord[];
}

export async function loadRecording(events: EventStore, taskId: string): Promise<Recording> {
  const records = (await events.listByTask(taskId)).filter((r) => r.replay_of === undefined);
  const first = records[0];
  if (!first) throw new ReplayError('incomplete_record', `no records for ${taskId}`);
  return { task_id: taskId, user_id: first.user_id, repo: first.repo, trace_id: first.trace_id, records };
}

function only(rec: Recording, hop: HopRecord['hop']): HopRecord {
  const r = rec.records.find((x) => x.hop === hop);
  if (!r) throw new ReplayError('incomplete_record', `${rec.task_id}: no '${hop}' record; the run cannot be rebuilt`);
  return r;
}

/** Read a body and check it still matches the hash recorded with it. */
async function readBody(bodies: BodyStore, ref: BodyRef | undefined, what: string): Promise<string> {
  if (!ref?.pointer) throw new ReplayError('incomplete_record', `${what}: body was not stored`);
  const text = await bodies.get(ref.pointer);
  if (text === undefined) throw new ReplayError('incomplete_record', `${what}: body missing at ${ref.pointer}`);
  if (sha256Hex(text) !== ref.sha256) throw new ReplayError('body_tampered', `${what}: body no longer matches its recorded hash`);
  return text;
}

// ─── Level 1: re-read ──────────────────────────────────────────────────────

export interface TimelineRow {
  readonly at: string;
  readonly hop: string;
  readonly span: string;
  readonly parent: string;
  readonly summary: string;
}

export function timeline(rec: Recording): TimelineRow[] {
  return rec.records.map((r) => ({
    at: r.at,
    hop: r.hop,
    span: r.span_id.slice(-6),
    parent: r.parent_span_id?.slice(-6) ?? '-',
    summary: summarize(r),
  }));
}

function summarize(r: HopRecord): string {
  switch (r.hop) {
    case 'hydration': {
      const used = (r.details?.['memory_used'] as { record_id: string; source_task_id: string }[] | undefined) ?? [];
      return used.length ? `memory: ${used.map((m) => `${m.record_id} (from ${m.source_task_id})`).join(', ')}` : 'no memory';
    }
    case 'agent':
      return `model ${r.versions?.['model_id']}, prompt ${r.versions?.['prompt_version']}, image ${r.versions?.['agent_image_digest']?.slice(0, 19)}`;
    case 'model_turn':
      return `turn ${r.ids?.['turn']}: ${r.details?.['stop_reason']}, $${r.cost?.cost_usd.toFixed(4)}`;
    case 'tool_call':
      return `${r.tool?.name} (${r.tool?.effect})${r.tool?.is_error ? ' ERROR' : ''}`;
    case 'verify':
      return r.ids?.['pr_url'] ?? 'no PR';
    case 'run_end':
      return `${r.details?.['turns']} turns, $${r.cost?.cost_usd.toFixed(4)}`;
    default:
      return Object.entries(r.ids ?? {}).map(([k, v]) => `${k}=${v}`).join(' ');
  }
}

// ─── Level 2: re-render ────────────────────────────────────────────────────

export interface RerenderResult {
  readonly ok: boolean;
  readonly user_prompt: { readonly expected: string; readonly actual: string };
  readonly system_prompt_version: { readonly expected: string; readonly actual: string };
}

/** The prompt parts a replay needs, rebuilt from the record and checked against it. */
interface PromptParts {
  readonly description: string;
  readonly memory: readonly MemoryPart[];
  readonly system: string;
}

async function promptParts(rec: Recording, bodies: BodyStore): Promise<PromptParts> {
  const hyd = only(rec, 'hydration');
  const agent = only(rec, 'agent');
  return {
    description: await readBody(bodies, hyd.inputs?.['description'], 'description'),
    memory: JSON.parse(await readBody(bodies, hyd.inputs?.['memory'], 'memory')) as MemoryPart[],
    system: await readBody(bodies, agent.inputs?.['system_prompt'], 'system_prompt'),
  };
}

export async function rerender(rec: Recording, bodies: BodyStore): Promise<RerenderResult> {
  const parts = await promptParts(rec, bodies);
  const hyd = only(rec, 'hydration');
  const agent = only(rec, 'agent');
  const userExpected = hyd.inputs?.['user_prompt']?.sha256 ?? '';
  const userActual = sha256Hex(renderUserPrompt(parts.description, parts.memory));
  const sysExpected = agent.versions?.['prompt_version'] ?? '';
  const sysActual = contentPromptVersion(parts.system);
  return {
    ok: userExpected === userActual && sysExpected === sysActual,
    user_prompt: { expected: userExpected, actual: userActual },
    system_prompt_version: { expected: sysExpected, actual: sysActual },
  };
}

// ─── Recorded tools ────────────────────────────────────────────────────────

/**
 * The only ToolRunner a replay gets. Calls are matched on (tool name, input
 * hash) and served in recorded order. Anything unmatched throws.
 */
export class RecordedTools implements ToolRunner {
  private readonly queues = new Map<string, { output: string; is_error: boolean }[]>();
  served = 0;

  constructor(entries: readonly { name: string; input_sha256: string; output: string; is_error: boolean }[]) {
    for (const e of entries) {
      const key = `${e.name}:${e.input_sha256}`;
      const q = this.queues.get(key) ?? [];
      q.push({ output: e.output, is_error: e.is_error });
      this.queues.set(key, q);
    }
  }

  async run(name: string, input: string): Promise<{ output: string; is_error: boolean }> {
    const next = this.queues.get(`${name}:${sha256Hex(input)}`)?.shift();
    if (!next) {
      throw new ReplayError('missing_recording', `tool call ${name}(${input.slice(0, 80)}) is not in the recording; refusing to call the real tool`);
    }
    this.served += 1;
    return next;
  }
}

async function recordedToolEntries(rec: Recording, bodies: BodyStore) {
  const out: { name: string; input_sha256: string; output: string; is_error: boolean }[] = [];
  for (const r of rec.records.filter((x) => x.hop === 'tool_call' && x.tool)) {
    const t = r.tool!;
    out.push({ name: t.name, input_sha256: t.input.sha256, output: await readBody(bodies, t.output, `tool_output ${t.name}`), is_error: t.is_error });
  }
  return out;
}

// ─── Levels 3 and 4: re-run ────────────────────────────────────────────────

export interface Caller {
  readonly user_id: string;
  readonly role: 'user' | 'operator';
}

/** Same rule as GET /tasks/{id}/replay (owner-scoped, get-task-replay.ts:68), plus operators. */
export function canReplay(caller: Caller, rec: Recording): boolean {
  return caller.role === 'operator' || caller.user_id === rec.user_id;
}

export interface ReplayChange {
  /** Leave these memory records out of the prompt. */
  readonly dropMemoryRecordIds?: readonly string[];
  readonly modelId?: string;
  readonly systemPrompt?: string;
}

export interface ReplayDeps {
  /** Where the replay's own records go. They carry replay_of. */
  readonly events: EventStore;
  readonly bodies: BodyStore;
  /** Pass a clock fixed at the original run's time. */
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly logger: Logger;
  /** The model. The only live dependency a replay has. */
  readonly model: Model;
}

export interface ReplayOptions {
  readonly caller: Caller;
  /** LLMs are not deterministic: run several times and report a rate. Default 5. */
  readonly runs?: number;
  readonly change?: ReplayChange;
  /** Each run may spend at most original cost × this. Default 1.5. */
  readonly costCapMultiplier?: number;
  readonly maxTurns?: number;
}

export type RunOutcome = 'reproduced' | 'different' | LoopStop | 'diverged';

export interface ReplayReport {
  readonly level: 3 | 4;
  readonly replay_of: string;
  readonly change: ReplayChange | null;
  readonly original_answer: string;
  readonly runs: number;
  readonly reproduced: number;
  readonly answers: readonly string[];
  readonly outcomes: readonly RunOutcome[];
  readonly cost_cap_usd: number;
  /** Set when a run asked for a tool call that is not in the recording. */
  readonly diverged?: string;
}

export async function replay(deps: ReplayDeps, rec: Recording, opts: ReplayOptions): Promise<ReplayReport> {
  if (!canReplay(opts.caller, rec)) throw new ReplayError('forbidden', `${opts.caller.user_id} may not replay ${rec.task_id}`);

  // Level 2 first: never re-run from a record that does not rebuild exactly.
  const check = await rerender(rec, deps.bodies);
  if (!check.ok) throw new ReplayError('incomplete_record', `${rec.task_id}: recorded prompt does not rebuild from its parts`);

  const parts = await promptParts(rec, deps.bodies);
  const agentRec = only(rec, 'agent');
  const end = only(rec, 'run_end');
  const originalAnswer = await readBody(deps.bodies, end.inputs?.['answer'], 'answer');
  const entries = await recordedToolEntries(rec, deps.bodies);

  const change = opts.change ?? null;
  const drop = new Set(change?.dropMemoryRecordIds ?? []);
  const memory = parts.memory.filter((m) => !drop.has(m.record_id));
  const userPrompt = renderUserPrompt(parts.description, memory);
  const system = change?.systemPrompt ?? parts.system;
  const modelId = change?.modelId ?? agentRec.versions?.['model_id'] ?? '';
  const costCap = (end.cost?.cost_usd ?? 0) * (opts.costCapMultiplier ?? 1.5);
  const maxTurns = opts.maxTurns ?? Math.max(1, Number(end.details?.['turns'] ?? 1)) + 2;

  const runs = opts.runs ?? 5;
  const answers: string[] = [];
  const outcomes: RunOutcome[] = [];
  let diverged: string | undefined;

  for (let i = 1; i <= runs; i += 1) {
    const recorder = new Recorder(deps, {
      task_id: `${rec.task_id}.replay-${i}`,
      user_id: rec.user_id,
      repo: rec.repo,
      replay_of: rec.task_id,
    });
    const root = { traceId: newTraceId(deps.ids), spanId: newSpanId(deps.ids) };
    await recorder.record('agent', root, null, {
      versions: { model_id: modelId, prompt_version: contentPromptVersion(system) },
      details: { level: change ? 4 : 3, change, original_trace_id: rec.trace_id },
    });
    try {
      const result = await agentLoop(
        { model: deps.model, tools: new RecordedTools(entries), rec: recorder, modelId, maxTurns, costCapUsd: costCap, clock: deps.clock },
        root,
        system,
        userPrompt,
      );
      answers.push(result.answer);
      if (result.stopped !== 'end_turn') outcomes.push(result.stopped);
      else outcomes.push(sha256Hex(result.answer) === sha256Hex(originalAnswer) ? 'reproduced' : 'different');
    } catch (err) {
      if (err instanceof ReplayError && err.kind === 'missing_recording') {
        diverged = err.message;
        outcomes.push('diverged');
        answers.push('');
        break; // the run left the recorded path; more runs would hit the same wall
      }
      throw err;
    }
  }

  return {
    level: change ? 4 : 3,
    replay_of: rec.task_id,
    change,
    original_answer: originalAnswer,
    runs: outcomes.length,
    reproduced: outcomes.filter((o) => o === 'reproduced').length,
    answers,
    outcomes,
    cost_cap_usd: costCap,
    ...(diverged !== undefined && { diverged }),
  };
}
