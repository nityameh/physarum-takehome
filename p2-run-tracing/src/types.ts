/**
 * The shapes this module writes and reads.
 *
 * A HopRecord is one row per hop of one task, all sharing a trace_id. It
 * stands in for a row of ABCA's TaskEventsTable (agent/src/progress_writer.py),
 * extended with the fields P2 says are missing: a span tree, input hashes
 * with pointers to the full bodies, versions, and cost.
 */

/** The hops of one ABCA task, in the order they run. */
export type Hop =
  | 'api' // create-task-core.ts
  | 'orchestrator' // orchestrate-task.ts
  | 'hydration' // context-hydration.ts + memory.ts
  | 'compute' // strategies/agentcore-strategy.ts
  | 'agent' // agent/src/server.py + pipeline.py
  | 'model_turn' // one Claude turn (runner.py)
  | 'tool_call' // one tool call (hooks.py)
  | 'verify' // post_hooks.py: build, lint, push, PR
  | 'memory_write' // agent/src/memory.py
  | 'run_end' // TRAJECTORY_RESULT + terminal task write
  | 'notify'; // fanout-task-events.ts

/**
 * A pointer to a full body (prompt, tool output, answer) kept outside the event.
 * The event carries only the hash and size; the body sits in S3 under the
 * user's prefix, like ABCA's --trace artifact. `pointer` is null when the body
 * could not be stored (the record is then marked incomplete, not dropped).
 */
export interface BodyRef {
  readonly sha256: string;
  readonly bytes: number;
  readonly pointer: string | null;
}

export interface Cost {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cost_usd: number;
}

/** Whether a tool can change anything outside the sandbox. Unknown tools count as 'write'. */
export type ToolEffect = 'read' | 'write';

export interface ToolCallRecord {
  readonly name: string;
  readonly input: BodyRef;
  readonly output: BodyRef;
  readonly is_error: boolean;
  readonly latency_ms: number;
  readonly effect: ToolEffect;
}

export interface HopRecord {
  readonly trace_id: string;
  readonly span_id: string;
  /** null only for the root span (the API hop, or a hop that had to start a new trace). */
  readonly parent_span_id: string | null;
  readonly task_id: string;
  readonly user_id: string;
  readonly repo: string;
  readonly hop: Hop;
  /** Always UTC (ISO 8601), like ABCA's `timestamp`. */
  readonly at: string;
  readonly ids?: Readonly<Record<string, string>>;
  readonly inputs?: Readonly<Record<string, BodyRef>>;
  readonly tool?: ToolCallRecord;
  readonly versions?: Readonly<Record<string, string>>;
  readonly cost?: Cost;
  readonly details?: Readonly<Record<string, unknown>>;
  /** Set only on records written by a replay. Fan-out and metrics skip these. */
  readonly replay_of?: string;
}

/** The task row. Stands in for ABCA's TaskTable item (cdk/src/handlers/shared/types.ts TaskRecord). */
export interface TaskRecord {
  readonly task_id: string;
  readonly user_id: string;
  readonly repo: string;
  readonly description: string;
  readonly created_at: string;
  readonly trace_id: string;
  readonly status: 'SUBMITTED' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  readonly finished_at?: string;
  readonly answer?: string;
  readonly pr_url?: string;
  readonly cost_usd?: number;
  // Versions. ABCA saves only prompt_version (a label hash). These are the additions.
  readonly prompt_version?: string;
  readonly prompt_version_label?: string;
  readonly model_id?: string;
  readonly agent_image_digest?: string;
  readonly git_sha?: string;
  /** True when some hop records were dropped (the event store failed). */
  readonly telemetry_incomplete?: boolean;
}

/** A memory record as AgentCore Memory holds it: the text plus the metadata ABCA writes. */
export interface MemoryRecord {
  readonly record_id: string;
  readonly text: string;
  /** ABCA writes this as metadata.task_id (agent/src/memory.py:130-138). */
  readonly source_task_id: string;
  /** ABCA writes this as metadata.content_sha256. */
  readonly content_sha256: string;
  readonly written_at: string;
}

export interface Message {
  readonly role: 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly tool_name?: string;
}

export interface ModelRequest {
  readonly model_id: string;
  readonly system: string;
  readonly messages: readonly Message[];
}

export interface ModelResponse {
  readonly text: string;
  /** At most one tool call per turn, to keep the fakes simple. */
  readonly tool_call?: { readonly name: string; readonly input: string };
  readonly usage: { readonly input_tokens: number; readonly output_tokens: number };
}

export interface ToolSchema {
  readonly name: string;
  readonly description: string;
  readonly input_schema: Readonly<Record<string, unknown>>;
}
