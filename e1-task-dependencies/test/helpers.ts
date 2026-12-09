import { FakeLauncher, FakeTaskStatus, ManualClock } from '../src/fakes';
import type { PlanSummary } from '../src/plan-api';
import { submitPlan } from '../src/plan-api';
import { handleEvent } from '../src/reconciler';
import type { Deps } from '../src/release';
import { InMemoryPlanStore } from '../src/store';
import type { FinishOn, PlanTaskRow, TaskFinishedEvent } from '../src/types';

export const OWNER = 'user-alice';
export const REPO = 'org/orders-service';

/**
 * A fresh, isolated world: store, fake launcher, manual clock and task-status table.
 * Pass a store to control timing, e.g. one that yields between operations.
 */
export function makeWorld(store: InMemoryPlanStore = new InMemoryPlanStore()) {
  const launcher = new FakeLauncher();
  const clock = new ManualClock();
  const taskStatus = new FakeTaskStatus();
  const deps: Deps = { store, launcher, clock, defaultBranch: 'main' };

  /** Submit a plan; fails the test if it was not accepted. */
  async function submit(
    tasks: { key: string; depends_on?: string[]; description?: string }[],
    options: { finishOn?: FinishOn; idempotencyKey?: string; owner?: string } = {},
  ): Promise<PlanSummary> {
    const res = await submitPlan(deps, options.owner ?? OWNER, {
      repo: REPO,
      ...(options.finishOn && { finish_on: options.finishOn }),
      tasks: tasks.map((t) => ({ description: `Do ${t.key}`, ...t })),
    }, options.idempotencyKey);
    if (res.status !== 201) throw new Error(`submit failed: ${JSON.stringify(res.body)}`);
    return (res.body as { data: PlanSummary }).data;
  }

  /** Rows of a plan keyed by task key. */
  async function rows(planId: string): Promise<Record<string, PlanTaskRow>> {
    return Object.fromEntries((await store.listRows(planId)).map((r) => [r.key, r]));
  }

  /** The event a task sends when it finishes. Defaults: COMPLETED, PR opened, build green. */
  function finished(taskId: string, overrides: Partial<TaskFinishedEvent> = {}): TaskFinishedEvent {
    const call = launcher.callFor(taskId);
    const branchName = call?.op === 'continue' ? call.branchName : `bgagent/${taskId}/work`;
    return {
      type: 'task_finished',
      taskId,
      status: 'COMPLETED',
      branchName,
      prNumber: Number(taskId.replace(/\D/g, '')) + 100,
      buildPassed: true,
      ...overrides,
    };
  }

  /** Deliver "task finished" for the task currently running for `key`. */
  async function finish(planId: string, key: string, overrides: Partial<TaskFinishedEvent> = {}) {
    const taskId = (await rows(planId))[key]?.taskId;
    if (!taskId) throw new Error(`task "${key}" has not been started`);
    return handleEvent(deps, finished(taskId, overrides));
  }

  return { store, launcher, clock, taskStatus, deps, submit, rows, finished, finish };
}

/**
 * A store that pauses for a seeded number of event-loop turns before every
 * operation, so two handlers running "at the same time" interleave differently
 * for each seed. Each operation itself stays atomic, as in DynamoDB.
 */
export class YieldingStore extends InMemoryPlanStore {
  private state: number;
  constructor(seed: number) {
    super();
    this.state = seed;
  }
  private async pause(): Promise<void> {
    this.state = (this.state * 1103515245 + 12345) % 2147483648; // tiny deterministic PRNG
    for (let i = this.state % 4; i > 0; i -= 1) await new Promise<void>((resolve) => setImmediate(resolve));
  }
  override async getRow(...args: Parameters<InMemoryPlanStore['getRow']>) { await this.pause(); return super.getRow(...args); }
  override async getPlan(...args: Parameters<InMemoryPlanStore['getPlan']>) { await this.pause(); return super.getPlan(...args); }
  override async listRows(...args: Parameters<InMemoryPlanStore['listRows']>) { await this.pause(); return super.listRows(...args); }
  override async findRowByTaskId(...args: Parameters<InMemoryPlanStore['findRowByTaskId']>) { await this.pause(); return super.findRowByTaskId(...args); }
  override async findRowByBranch(...args: Parameters<InMemoryPlanStore['findRowByBranch']>) { await this.pause(); return super.findRowByBranch(...args); }
  override async updateIf(...args: Parameters<InMemoryPlanStore['updateIf']>) { await this.pause(); return super.updateIf(...args); }
}
