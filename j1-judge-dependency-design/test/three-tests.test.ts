/**
 * The three tests I would ask for before trusting the AI's design, run against
 * the AI's design (naive) AND our E1.
 *
 * How to read the results: each assertion states what a CORRECT scheduler does.
 * Where a design is known not to meet it, the test is declared with
 * `test.failing`: Jest then passes only if the assertion FAILS. So a green run
 * means "every failure listed in KNOWN_FAILURES still happens, and nothing else
 * fails". If someone fixes one, its `test.failing` turns red and must be
 * flipped to `test`: the list cannot silently go stale.
 *
 * `npm run report` prints the observed numbers behind each result.
 */

import type { SchedulerUnderTest } from '../src/harness';
import { e1Scheduler, naiveScheduler } from '../src/harness';
import { badPlan, completedButNotFinished, concurrentScans, predecessorFails, startingPointOfB } from '../src/scenarios';

type Name = SchedulerUnderTest['name'];

const KNOWN_FAILURES: Record<Name, ReadonlySet<string>> = {
  naive: new Set(['1', '2a', '2b', '2c', '2d', '3a', '3b', '3c']),
  // Was ['2c'] until PR #4: a "PR closed" event that arrived while A was still
  // `released` was ignored, so a later scan counted A as green and started B.
  // These tests found it; PR #4 fixed it; this list going red proved the fix.
  e1: new Set(),
};

const SCHEDULERS: readonly [Name, () => SchedulerUnderTest][] = [
  ['naive', () => naiveScheduler()],
  ['e1', () => e1Scheduler('pr_green')],
];

describe.each(SCHEDULERS)('%s', (name, make) => {
  /** `test`, or `test.failing` if this case is a known failure for this design. */
  const check = (id: string) => (KNOWN_FAILURES[name].has(id) ? test.failing : test);

  describe('Test 1: exactly once under concurrency', () => {
    check('1')('1. A finishes; 20 scans run at once → B is started exactly once', async () => {
      const seen = await concurrentScans(make(), 20);
      expect(seen.bStarts).toBe(1);
    });
  });

  describe('Test 2: COMPLETED is not "finished"', () => {
    check('2a')('2a. A COMPLETED with a FAILED build → B never starts, and says why', async () => {
      const seen = await completedButNotFinished(make(), { status: 'COMPLETED', buildPassed: false });
      expect(seen.bStarts).toBe(0);
      expect(seen.bStatus).toBe('skipped');
      expect(seen.bReason).toMatch(/dependency "a" failed/);
    });

    check('2b')('2b. A COMPLETED with NO build result → B never starts (ABCA lets this through with `!== false`)', async () => {
      const seen = await completedButNotFinished(make(), { status: 'COMPLETED' });
      expect(seen.bStarts).toBe(0);
      expect(seen.bStatus).toBe('skipped');
    });

    check('2c')('2c. A COMPLETED and green, but its PR was closed WITHOUT merging → B never starts', async () => {
      const seen = await completedButNotFinished(make(), { status: 'COMPLETED', buildPassed: true }, { closePrUnmerged: true });
      expect(seen.bStarts).toBe(0);
      expect(seen.bStatus).toBe('skipped');
    });

    check('2d')('2d. A green, PR open, not merged → B starts from A\'s branch, not from main', async () => {
      const seen = await startingPointOfB(make());
      expect(seen.bStarts).toBe(1);
      expect(seen.aBranch).toBeDefined();
      expect(seen.bBase).toBe(seen.aBranch);
    });
  });

  describe('Test 3: failure does not hang', () => {
    check('3a')('3a. A FAILED → after ONE scan B is skipped with a reason, and the plan reports failed', async () => {
      const seen = await predecessorFails(make());
      expect(seen.bStatus).toBe('skipped');
      expect(seen.bReason).toMatch(/dependency "a" failed/);
      expect(seen.planAfterOneScan).toBe('failed');
    });

    check('3b')('3b. A and B depend on each other → rejected at submit, and the message names the cycle', async () => {
      const seen = await badPlan(make(), 'cycle');
      expect(seen.accepted).toBe(false);
      expect(seen.reason).toMatch(/cycle/);
    });

    check('3c')('3c. depends_on has a typo ("aa") → rejected at submit', async () => {
      const seen = await badPlan(make(), 'missing_dependency');
      expect(seen.accepted).toBe(false);
      expect(seen.reason).toMatch(/aa/);
    });
  });
});

// ── What the naive design actually does, in numbers ─────────────────────────
// These pass. They pin the failure modes above to concrete behaviour, so the
// critique is evidence, not opinion.

describe('naive: the failures, measured', () => {
  test('Test 1: 20 concurrent scans start B 20 times: 20 agents, 20 branches, 20 PRs', async () => {
    expect((await concurrentScans(naiveScheduler(), 20)).bStarts).toBe(20);
  });

  test('Test 1: even TWO overlapping scans (a slow scan and the next tick) start B twice', async () => {
    expect((await concurrentScans(naiveScheduler(), 2)).bStarts).toBe(2);
  });

  test('Test 1, nuance: an ATOMIC idempotency key in the launcher would rescue it, but ABCA\'s check is not atomic (F1)', async () => {
    expect((await concurrentScans(naiveScheduler(), 20, { atomicLauncherKey: true })).bStarts).toBe(1);
  });

  test('Test 2: a red build, a missing build result, and a rejected PR all start B', async () => {
    const red = await completedButNotFinished(naiveScheduler(), { status: 'COMPLETED', buildPassed: false });
    const missing = await completedButNotFinished(naiveScheduler(), { status: 'COMPLETED' });
    const rejected = await completedButNotFinished(naiveScheduler(), { status: 'COMPLETED', buildPassed: true }, { closePrUnmerged: true });
    expect([red.bStarts, missing.bStarts, rejected.bStarts]).toEqual([1, 1, 1]);
  });

  test('Test 2: B starts from main, which does not contain A\'s unmerged work', async () => {
    const seen = await startingPointOfB(naiveScheduler());
    expect(seen.bBase).toBe('main');
    expect(seen.aBranch).not.toBe('main');
  });

  test('Test 3: A FAILED → after 100 scans B is still PENDING, no reason, plan still "running"', async () => {
    const seen = await predecessorFails(naiveScheduler(), 100);
    expect(seen).toMatchObject({ bStatus: 'PENDING', planAfterManyScans: 'running' });
    expect(seen.bReason).toBeUndefined();
  });

  test('Test 3: a cycle is accepted; 100 scans later nothing has started and the plan is "running"', async () => {
    expect(await badPlan(naiveScheduler(), 'cycle')).toEqual({ accepted: true, agentsStartedAfterScans: 0, planAfterScans: 'running' });
  });

  test('Test 3: a typo is accepted; A runs, B waits forever', async () => {
    expect(await badPlan(naiveScheduler(), 'missing_dependency')).toEqual({ accepted: true, agentsStartedAfterScans: 1, planAfterScans: 'running' });
  });
});

describe('e1: the hole these tests found, now closed (PR #4)', () => {
  test('2c: a PR closed while A is still running is remembered, so the next scan fails A and skips B with a reason', async () => {
    const seen = await completedButNotFinished(e1Scheduler('pr_green'), { status: 'COMPLETED', buildPassed: true }, { closePrUnmerged: true });
    // Before PR #4: { aStatus: 'succeeded', bStarts: 1, bStatus: 'released' }.
    expect(seen).toMatchObject({ aStatus: 'failed', bStarts: 0, bStatus: 'skipped', bReason: 'not started: dependency "a" failed' });
  });
});
