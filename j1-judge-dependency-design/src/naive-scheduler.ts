/**
 * The AI's proposal for E1, implemented LITERALLY, so it can be tested rather
 * than argued about:
 *
 *   "Add a depends_on list to each task. Run a scheduled function every minute
 *    that scans all tasks and starts any whose dependencies are COMPLETED."
 *
 * Where the proposal is silent, this file takes the simplest reading and says so
 * in a `SILENT:` comment. Nothing here is made worse than the proposal on purpose;
 * where a choice was open, the generous one was taken (e.g. it passes the task id
 * as an idempotency key, which the proposal never mentions).
 *
 * Do not use this. It exists to be judged by test/three-tests.test.ts.
 */

import type { LaunchResult, TaskLauncher } from '../../e1-task-dependencies/src/ports';
import type { TaskTerminalStatus } from '../../e1-task-dependencies/src/types';

/** "Add a depends_on list to each task": the task record itself carries the edges. */
export interface NaiveTask {
  readonly id: string;
  readonly repo: string;
  readonly description: string;
  readonly dependsOn: readonly string[];
  /** The platform's task status. The proposal's only signal is `COMPLETED`. */
  readonly status: 'PENDING' | 'RUNNING' | TaskTerminalStatus;
  readonly taskId?: string;
  readonly branchName?: string;
  // Facts the platform records about a finished task. The scan never reads them,
  // because the proposal only asks "is it COMPLETED?".
  readonly prNumber?: number;
  readonly buildPassed?: boolean;
  readonly prState?: 'open' | 'closed' | 'merged';
}

export interface NaiveTaskTable {
  insert(tasks: readonly NaiveTask[]): Promise<void>;
  /** "Scans all tasks": every task ever created, finished or not. */
  listAll(): Promise<NaiveTask[]>;
  update(id: string, patch: Partial<NaiveTask>): Promise<void>;
}

/** In-memory table. Counts rows read, so the scale cost can be measured. */
export class InMemoryNaiveTaskTable implements NaiveTaskTable {
  private readonly tasks = new Map<string, NaiveTask>();
  rowsRead = 0;

  async insert(tasks: readonly NaiveTask[]): Promise<void> {
    for (const t of tasks) this.tasks.set(t.id, structuredClone(t));
  }

  async listAll(): Promise<NaiveTask[]> {
    this.rowsRead += this.tasks.size;
    return [...this.tasks.values()].map((t) => structuredClone(t));
  }

  async update(id: string, patch: Partial<NaiveTask>): Promise<void> {
    const current = this.tasks.get(id);
    // SILENT: the proposal has no conditional write, so this is a plain overwrite.
    if (current) this.tasks.set(id, structuredClone({ ...current, ...patch }));
  }
}

export interface NaiveTaskSpec {
  readonly id: string;
  readonly description: string;
  readonly dependsOn?: readonly string[];
}

/**
 * SILENT: the proposal says nothing about checking the list, so nothing is
 * checked. A cycle or a typo in depends_on is stored as given.
 */
export async function submitTasks(table: NaiveTaskTable, repo: string, specs: readonly NaiveTaskSpec[]): Promise<void> {
  await table.insert(specs.map((s) => ({
    id: s.id,
    repo,
    description: s.description,
    dependsOn: [...(s.dependsOn ?? [])],
    status: 'PENDING' as const,
  })));
}

export interface ScanResult {
  readonly started: readonly string[];
}

/** The scheduled function. Runs "every minute". */
export async function scanOnce(table: NaiveTaskTable, launcher: TaskLauncher, ownerId: string): Promise<ScanResult> {
  const all = await table.listAll();
  const byId = new Map(all.map((t) => [t.id, t]));
  const started: string[] = [];

  for (const task of all) {
    // CHECK: is it waiting, and is every dependency COMPLETED?
    if (task.status !== 'PENDING') continue;
    const ready = task.dependsOn.every((d) => byId.get(d)?.status === 'COMPLETED');
    if (!ready) continue;

    // ACT: start it. Another scan can pass the same CHECK before this write lands.
    const result: LaunchResult = await launcher.create({
      repo: task.repo,
      description: task.description,
      // SILENT: the proposal never says where B starts. The default branch is the
      // only branch it knows, and it does not contain A's unmerged work.
      baseBranch: 'main',
      mergeBranches: [],
      // SILENT: not in the proposal. Passing the task id is the generous reading.
      idempotencyKey: task.id,
      ownerId,
    });
    if (result.kind !== 'created') continue; // SILENT: no failure handling; the next scan tries again
    await table.update(task.id, { status: 'RUNNING', taskId: result.taskId, branchName: result.branchName });
    started.push(task.id);
  }
  return { started };
}
