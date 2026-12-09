/**
 * The edges of this module: everything it needs from the rest of the platform.
 *
 * Each interface maps to one real ABCA piece. Plugging this module into ABCA
 * means writing one small adapter per interface; the logic does not change.
 * Tests and the demo use the in-memory fakes in `fakes.ts`.
 */

import type { HopRecord, MemoryRecord, ModelRequest, ModelResponse, TaskRecord } from './types';

/** ABCA: TaskEventsTable (PK task_id, SK event_id), written by progress_writer.py and emitTaskEvent. */
export interface EventStore {
  append(record: HopRecord): Promise<void>;
  /** In write order. ABCA: Query on task_id, ScanIndexForward true (ULIDs sort by time). */
  listByTask(taskId: string): Promise<HopRecord[]>;
}

/** ABCA: the --trace S3 bucket, keyed under the user's prefix (agent/src/telemetry.py:435). */
export interface BodyStore {
  put(pointer: string, body: string): Promise<void>;
  get(pointer: string): Promise<string | undefined>;
}

/** ABCA: TaskTable, plus a user_id + created_at index (the one `bgagent list` reads). */
export interface TaskStore {
  put(task: TaskRecord): Promise<void>;
  update(taskId: string, fields: Partial<TaskRecord>): Promise<void>;
  get(taskId: string): Promise<TaskRecord | undefined>;
  listByUser(userId: string): Promise<TaskRecord[]>;
}

/** ABCA: AgentCore Memory, read by cdk/src/handlers/shared/memory.ts, written by agent/src/memory.py. */
export interface MemoryStore {
  search(namespace: string, query: string, limit: number): Promise<MemoryRecord[]>;
  write(namespace: string, text: string, sourceTaskId: string): Promise<string>;
}

/** ABCA: Claude Code calling Bedrock (agent/src/runner.py, CLAUDE_CODE_USE_BEDROCK=1). */
export interface Model {
  complete(req: ModelRequest): Promise<ModelResponse>;
}

/** ABCA: the agent's tools, each call passing through pre_tool_use_hook (agent/src/hooks.py). */
export interface ToolRunner {
  run(name: string, input: string): Promise<{ output: string; is_error: boolean }>;
}

/** ABCA: ensure_pushed + PR creation in agent/src/post_hooks.py. */
export interface GitHub {
  openPullRequest(repo: string, branch: string, title: string): Promise<string>;
}

/** ABCA: cdk/src/handlers/fanout-task-events.ts (Slack, GitHub comment, email). */
export interface FanOut {
  send(channel: string, record: HopRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

/** Random ids. Injected so tests are deterministic. */
export interface IdSource {
  /** `bytes` random bytes as lowercase hex. */
  hex(bytes: number): string;
}

export interface Logger {
  warn(message: string, fields?: Record<string, unknown>): void;
}
