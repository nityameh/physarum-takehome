/**
 * In-memory stand-ins for the platform, used by the tests and the demo.
 * They behave like the real systems in the ways the scheduler depends on:
 * the launcher is idempotent on its key (as ABCA's createTaskCore is meant to
 * be), and the clock only moves when a test moves it.
 */

import type { Clock, ContinueTaskRequest, CreateTaskRequest, LaunchResult, TaskLauncher, TaskStatusReader } from './ports';
import type { TaskFinishedEvent } from './types';

export type LaunchCall =
  | ({ readonly op: 'create' } & CreateTaskRequest)
  | ({ readonly op: 'continue' } & ContinueTaskRequest);

export class FakeLauncher implements TaskLauncher {
  /** Every call, including replays. */
  readonly calls: LaunchCall[] = [];
  /** Distinct tasks actually started: what a duplicate start would show up in. */
  readonly started: { taskId: string; call: LaunchCall }[] = [];
  private readonly byKey = new Map<string, LaunchResult>();
  private next = 1;

  /**
   * Optional override: return a result to force it (e.g. an error), or
   * undefined for the normal behaviour.
   */
  respond?: (call: LaunchCall) => LaunchResult | undefined;
  /**
   * When false, every call starts a NEW task even with a repeated key. Used to
   * prove the claim alone prevents duplicates. ABCA's own key check is not
   * atomic (an eventually consistent index lookup), so it cannot be relied on.
   */
  honourIdempotencyKey = true;
  /** Optional pause inside the launch, so tests can interleave callers. */
  delay?: () => Promise<void>;

  async create(req: CreateTaskRequest): Promise<LaunchResult> {
    return this.launch({ op: 'create', ...req });
  }

  async continueOnPr(req: ContinueTaskRequest): Promise<LaunchResult> {
    return this.launch({ op: 'continue', ...req });
  }

  private async launch(call: LaunchCall): Promise<LaunchResult> {
    this.calls.push(call);
    if (this.delay) await this.delay();
    const forced = this.respond?.(call);
    if (forced) return forced;

    const replay = this.honourIdempotencyKey ? this.byKey.get(call.idempotencyKey) : undefined;
    if (replay) return replay;

    const taskId = `task-${String(this.next++).padStart(3, '0')}`;
    const branchName = call.op === 'continue' ? call.branchName : `bgagent/${taskId}/work`;
    const result: LaunchResult = { kind: 'created', taskId, branchName };
    this.byKey.set(call.idempotencyKey, result);
    this.started.push({ taskId, call });
    return result;
  }

  /** The call that started a task, looked up by task id. */
  callFor(taskId: string): LaunchCall | undefined {
    return this.started.find((s) => s.taskId === taskId)?.call;
  }
}

export class ManualClock implements Clock {
  private ms: number;
  constructor(start = '2026-12-09T10:00:00.000Z') {
    this.ms = Date.parse(start);
  }
  now(): Date {
    return new Date(this.ms);
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}

/** What the TaskTable would say about each task. Tests set entries to simulate finished tasks. */
export class FakeTaskStatus implements TaskStatusReader {
  readonly states = new Map<string, TaskFinishedEvent | 'running'>();
  async get(taskId: string): Promise<TaskFinishedEvent | 'running' | undefined> {
    return this.states.get(taskId);
  }
}
