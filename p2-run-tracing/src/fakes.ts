/**
 * In-memory stand-ins for every port, used by the tests and the demo.
 * No AWS account, no network, deterministic.
 */

import type { BodyStore, Clock, EventStore, FanOut, GitHub, IdSource, Logger, MemoryStore, Model, TaskStore, ToolRunner } from './ports';
import type { HopRecord, MemoryRecord, ModelRequest, ModelResponse, TaskRecord } from './types';
import { sha256Hex } from './versions';

export class InMemoryEventStore implements EventStore {
  readonly records: HopRecord[] = [];
  /** Fail this many writes from now on (Infinity = always). Simulates DynamoDB throttling. */
  failNextWrites = 0;

  async append(record: HopRecord): Promise<void> {
    if (this.failNextWrites > 0) {
      this.failNextWrites -= 1;
      throw new Error('ProvisionedThroughputExceededException');
    }
    this.records.push(record);
  }

  async listByTask(taskId: string): Promise<HopRecord[]> {
    return this.records.filter((r) => r.task_id === taskId);
  }

  byReplayOf(taskId: string): HopRecord[] {
    return this.records.filter((r) => r.replay_of === taskId);
  }
}

export class InMemoryBodyStore implements BodyStore {
  readonly bodies = new Map<string, string>();
  failWrites = false;

  async put(pointer: string, body: string): Promise<void> {
    if (this.failWrites) throw new Error('S3 unavailable');
    this.bodies.set(pointer, body);
  }

  async get(pointer: string): Promise<string | undefined> {
    return this.bodies.get(pointer);
  }
}

export class InMemoryTaskStore implements TaskStore {
  readonly tasks = new Map<string, TaskRecord>();

  async put(task: TaskRecord): Promise<void> {
    this.tasks.set(task.task_id, task);
  }

  async update(taskId: string, fields: Partial<TaskRecord>): Promise<void> {
    const t = this.tasks.get(taskId);
    if (!t) throw new Error(`no task ${taskId}`);
    this.tasks.set(taskId, { ...t, ...fields });
  }

  async get(taskId: string): Promise<TaskRecord | undefined> {
    return this.tasks.get(taskId);
  }

  async listByUser(userId: string): Promise<TaskRecord[]> {
    return [...this.tasks.values()].filter((t) => t.user_id === userId);
  }
}

export class InMemoryMemoryStore implements MemoryStore {
  readonly records = new Map<string, MemoryRecord[]>();
  writes = 0;
  private seq = 0;

  constructor(private readonly clock: Clock) {}

  /** Put a record in directly, as if an earlier task had written it. */
  seed(namespace: string, text: string, sourceTaskId: string, writtenAt: string): string {
    const record_id = `mem-${String(++this.seq).padStart(4, '0')}`;
    const list = this.records.get(namespace) ?? [];
    list.push({ record_id, text, source_task_id: sourceTaskId, content_sha256: sha256Hex(text), written_at: writtenAt });
    this.records.set(namespace, list);
    return record_id;
  }

  /** Change a record's text without updating its hash (tampering, or a bad migration). */
  tamper(namespace: string, recordId: string, newText: string): void {
    const list = this.records.get(namespace) ?? [];
    this.records.set(namespace, list.map((r) => (r.record_id === recordId ? { ...r, text: newText } : r)));
  }

  async search(namespace: string, _query: string, limit: number): Promise<MemoryRecord[]> {
    return (this.records.get(namespace) ?? []).slice(0, limit);
  }

  async write(namespace: string, text: string, sourceTaskId: string): Promise<string> {
    this.writes += 1;
    return this.seed(namespace, text, sourceTaskId, this.clock.now().toISOString());
  }
}

export class ManualClock implements Clock {
  /** If set, every now() moves time forward by this much, so a demo timeline shows real gaps. */
  tickMs = 0;
  constructor(private t: number) {}
  static at(iso: string): ManualClock {
    return new ManualClock(Date.parse(iso));
  }
  now(): Date {
    const d = new Date(this.t);
    this.t += this.tickMs;
    return d;
  }
  set(iso: string): void {
    this.t = Date.parse(iso);
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

/** Deterministic, never all-zero ids. */
export class SeqIds implements IdSource {
  private n = 0;
  hex(bytes: number): string {
    this.n += 1;
    return this.n.toString(16).padStart(bytes * 2, '0').slice(-bytes * 2);
  }
}

export class CapturingLogger implements Logger {
  readonly warnings: { message: string; fields?: Record<string, unknown> }[] = [];
  warn(message: string, fields?: Record<string, unknown>): void {
    this.warnings.push({ message, ...(fields && { fields }) });
  }
}

export class FakeGitHub implements GitHub {
  readonly prs: { repo: string; branch: string; title: string }[] = [];
  async openPullRequest(repo: string, branch: string, title: string): Promise<string> {
    this.prs.push({ repo, branch, title });
    return `https://github.com/${repo}/pull/${this.prs.length}`;
  }
}

export class FakeFanOut implements FanOut {
  readonly sent: { channel: string; record: HopRecord }[] = [];
  async send(channel: string, record: HopRecord): Promise<void> {
    this.sent.push({ channel, record });
  }
}

/** A repository the agent can read and write. Counts calls, so tests can prove a replay never reached it. */
export class FakeRepoTools implements ToolRunner {
  readonly calls: { name: string; input: string }[] = [];
  constructor(readonly files: Map<string, string>) {}

  async run(name: string, input: string): Promise<{ output: string; is_error: boolean }> {
    this.calls.push({ name, input });
    const args = JSON.parse(input) as { path?: string; content?: string };
    if (name === 'read_file') {
      const content = this.files.get(args.path ?? '');
      return content === undefined ? { output: `no such file: ${args.path}`, is_error: true } : { output: content, is_error: false };
    }
    if (name === 'write_file') {
      this.files.set(args.path ?? '', args.content ?? '');
      return { output: `wrote ${args.path}`, is_error: false };
    }
    return { output: `unknown tool ${name}`, is_error: true };
  }
}

/**
 * The demo's coding agent. Turn 1 reads src/config.ts. Turn 2 writes the
 * health route under the API base path.
 *
 * Its flaw, on purpose: when memory states a base path, it trusts memory over
 * the code it just read. A stale memory record therefore produces a wrong
 * answer even though the right value was in the tool output.
 */
export class ScriptedCodingModel implements Model {
  calls = 0;

  async complete(req: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    const prompt = req.messages[0]?.content ?? '';
    const toolOutputs = req.messages.filter((m) => m.role === 'tool');
    const inputTokens = Math.ceil((req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0)) / 4);

    if (toolOutputs.length === 0) {
      const text = 'Reading the config to find the API base path.';
      return { text, tool_call: { name: 'read_file', input: JSON.stringify({ path: 'src/config.ts' }) }, usage: { input_tokens: inputTokens, output_tokens: 20 } };
    }
    const fromCode = /API_BASE = '([^']+)'/.exec(toolOutputs[0]!.content)?.[1];
    const fromMemory = /base path is (\/\w+)/.exec(prompt)?.[1];
    const base = fromMemory ?? fromCode ?? '/';
    const text = `Added GET ${base}/health in src/routes/health.ts`;
    return { text, usage: { input_tokens: inputTokens, output_tokens: 30 } };
  }
}

/** Wraps a model and changes the final answer on the listed final-answer calls (1-based). Simulates sampling noise. */
export class FlakyModel implements Model {
  private finals = 0;
  constructor(
    private readonly inner: Model,
    private readonly flipOn: ReadonlySet<number>,
  ) {}

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const res = await this.inner.complete(req);
    if (res.tool_call) return res;
    this.finals += 1;
    return this.flipOn.has(this.finals) ? { ...res, text: `${res.text} (and a different variant)` } : res;
  }
}

/** A model that always asks for a tool call nobody recorded, to show a replay refusing to call real tools. */
export class WanderingModel implements Model {
  async complete(_req: ModelRequest): Promise<ModelResponse> {
    return { text: 'Let me look at another file.', tool_call: { name: 'read_file', input: JSON.stringify({ path: 'src/secrets.ts' }) }, usage: { input_tokens: 100, output_tokens: 10 } };
  }
}
