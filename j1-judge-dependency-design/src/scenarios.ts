/**
 * The three tests I would ask for before trusting a dependency scheduler.
 * Each scenario runs against any `SchedulerUnderTest` and returns what it
 * OBSERVED. The tests assert on the observations; `demo/report.ts` prints them
 * side by side. One scenario, one source of truth.
 *
 *   Test 1  Exactly once under concurrency.
 *   Test 2  COMPLETED is not "finished".
 *   Test 3  Failure does not hang.
 */

import type { SchedulerUnderTest, TaskOutcome } from './harness';
import { GREEN, baseOf, startsOf } from './harness';

/** Lets every waiting caller run before continuing, so concurrent scans interleave. */
const yieldToOthers = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A depends on nothing; B depends on A. A is started by the first scan (or at submit). */
async function chainAB(s: SchedulerUnderTest): Promise<void> {
  const submitted = await s.submit([{ key: 'a' }, { key: 'b', dependsOn: ['a'] }]);
  if (!submitted.accepted) throw new Error(`a valid plan was rejected: ${submitted.reason}`);
  await s.scan();
}

// ── Test 1: exactly once under concurrency ──────────────────────────────────

export interface ConcurrencyObservation {
  readonly scans: number;
  readonly bStarts: number;
}

/**
 * A finishes green. Then N scans run at the same time: a slow scan overlapping
 * the next tick, a scheduler that fires twice, or two copies of the job.
 *
 * The launcher does NOT de-duplicate on the idempotency key, because ABCA's key
 * check is not atomic (Update 1, finding F1). So the scheduler itself must
 * guarantee one start. `atomicLauncherKey: true` shows what happens if it could
 * rely on the launcher instead.
 */
export async function concurrentScans(
  s: SchedulerUnderTest,
  scans = 20,
  options: { atomicLauncherKey?: boolean } = {},
): Promise<ConcurrencyObservation> {
  await chainAB(s);
  await s.taskEnds('a', GREEN);

  s.launcher.honourIdempotencyKey = options.atomicLauncherKey ?? false;
  s.launcher.delay = yieldToOthers; // starting an agent takes time; other scans run meanwhile
  await Promise.all(Array.from({ length: scans }, () => s.scan()));

  return { scans, bStarts: startsOf(s, 'b') };
}

// ── Test 2: COMPLETED is not "finished" ─────────────────────────────────────

export interface GateObservation {
  readonly aStatus: string;
  readonly bStarts: number;
  readonly bStatus: string;
  readonly bReason?: string;
}

/** A ends COMPLETED, but something about it means B must not start. */
export async function completedButNotFinished(
  s: SchedulerUnderTest,
  outcome: TaskOutcome,
  options: { closePrUnmerged?: boolean } = {},
): Promise<GateObservation> {
  await chainAB(s);
  await s.taskEnds('a', outcome);
  if (options.closePrUnmerged) await s.prClosed('a', false); // a reviewer rejected A before any scan ran
  for (let i = 0; i < 3; i++) await s.scan();

  const b = await s.stateOf('b');
  return {
    aStatus: (await s.stateOf('a')).status,
    bStarts: startsOf(s, 'b'),
    bStatus: b.status,
    ...(b.reason !== undefined && { bReason: b.reason }),
  };
}

export interface BaseObservation {
  readonly bStarts: number;
  readonly aBranch?: string;
  readonly bBase?: string;
}

/**
 * A is green and its PR is open (not merged). B starts. Does B start from code
 * that contains A's work? Under "finished = PR green", it must start from A's
 * branch: `main` does not have A's change yet.
 */
export async function startingPointOfB(s: SchedulerUnderTest): Promise<BaseObservation> {
  await chainAB(s);
  await s.taskEnds('a', GREEN);
  await s.scan();
  const aBranch = await s.branchOf('a');
  const bBase = baseOf(s, 'b');
  return {
    bStarts: startsOf(s, 'b'),
    ...(aBranch !== undefined && { aBranch }),
    ...(bBase !== undefined && { bBase }),
  };
}

// ── Test 3: failure does not hang ───────────────────────────────────────────

export interface FailureObservation {
  readonly bStatus: string;
  readonly bReason?: string;
  readonly planAfterOneScan: string;
  readonly planAfterManyScans: string;
  readonly manyScans: number;
}

/** A ends FAILED. After ONE scan, B must be skipped with a reason, and the plan must say failed. */
export async function predecessorFails(s: SchedulerUnderTest, manyScans = 100): Promise<FailureObservation> {
  await chainAB(s);
  await s.taskEnds('a', { status: 'FAILED' });
  await s.scan();
  const b = await s.stateOf('b');
  const planAfterOneScan = await s.planState();
  for (let i = 1; i < manyScans; i++) await s.scan();
  return {
    bStatus: b.status,
    ...(b.reason !== undefined && { bReason: b.reason }),
    planAfterOneScan,
    planAfterManyScans: await s.planState(),
    manyScans,
  };
}

export interface BadPlanObservation {
  readonly accepted: boolean;
  readonly reason?: string;
  /** If accepted: what 100 scans later looks like. */
  readonly agentsStartedAfterScans?: number;
  readonly planAfterScans?: string;
}

/** A plan that can never finish must be rejected when it is submitted, not discovered never. */
export async function badPlan(
  s: SchedulerUnderTest,
  kind: 'cycle' | 'missing_dependency',
  scans = 100,
): Promise<BadPlanObservation> {
  const tasks = kind === 'cycle'
    ? [{ key: 'a', dependsOn: ['b'] }, { key: 'b', dependsOn: ['a'] }]
    : [{ key: 'a' }, { key: 'b', dependsOn: ['aa'] }]; // typo: "aa" for "a"
  const res = await s.submit(tasks);
  if (!res.accepted) return { accepted: false, reason: res.reason };

  for (let i = 0; i < scans; i++) await s.scan();
  // For the typo plan, finish A so only B is left waiting.
  if (kind === 'missing_dependency') {
    await s.taskEnds('a', GREEN);
    for (let i = 0; i < scans; i++) await s.scan();
  }
  return {
    accepted: true,
    agentsStartedAfterScans: s.launcher.started.length,
    planAfterScans: await s.planState(),
  };
}
