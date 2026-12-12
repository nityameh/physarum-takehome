import { selectBase } from '../src/base-branch';
import { applyPullRequestState, judgeTaskFinished } from '../src/finish-rule';
import type { PlanTaskRow, TaskFinishedEvent } from '../src/types';

const event = (overrides: Partial<TaskFinishedEvent> = {}): TaskFinishedEvent => ({
  type: 'task_finished', taskId: 't1', status: 'COMPLETED', prNumber: 7, buildPassed: true, ...overrides,
});

describe('judgeTaskFinished: what "finished" means', () => {
  test('pr_green: COMPLETED + PR + green build → succeeded', () => {
    expect(judgeTaskFinished(event(), 'pr_green')).toEqual({ verdict: 'succeeded' });
  });

  test('merged: the same task only reaches awaiting_merge; a human merge is still needed', () => {
    expect(judgeTaskFinished(event(), 'merged')).toEqual({ verdict: 'awaiting_merge' });
  });

  test.each(['FAILED', 'CANCELLED', 'TIMED_OUT'] as const)('%s → failed', (status) => {
    expect(judgeTaskFinished(event({ status }), 'pr_green')).toMatchObject({ verdict: 'failed' });
  });

  test('a red build → failed (ABCA agrees)', () => {
    expect(judgeTaskFinished(event({ buildPassed: false }), 'pr_green')).toMatchObject({ verdict: 'failed' });
  });

  test('a MISSING build result → failed (ABCA treats it as a pass with `!== false`)', () => {
    const { buildPassed: _omit, ...noBuild } = event();
    expect(judgeTaskFinished(noBuild, 'pr_green')).toMatchObject({ verdict: 'failed', reason: expect.stringContaining('no build result') });
  });

  test('COMPLETED without a PR → failed: there is nothing for a dependent to build on', () => {
    const { prNumber: _omit, ...noPr } = event();
    expect(judgeTaskFinished(noPr, 'pr_green')).toMatchObject({ verdict: 'failed' });
  });
});

const row = (key: string, branchName?: string): PlanTaskRow => ({
  planId: 'p', key, description: key, dependsOn: [], status: 'succeeded', attempt: 0, updatedAt: '',
  ...(branchName !== undefined && { branchName }),
});

describe('applyPullRequestState: what GitHub said overrides what the task said', () => {
  test('no PR event yet → the task\'s own verdict stands', () => {
    expect(applyPullRequestState({ verdict: 'awaiting_merge' }, undefined)).toEqual({ verdict: 'awaiting_merge' });
  });

  test('PR closed without merging → failed, even if the task reported a green build', () => {
    expect(applyPullRequestState({ verdict: 'succeeded' }, 'closed')).toMatchObject({ verdict: 'failed' });
  });

  test('PR merged → succeeded with no warning when the task was green', () => {
    expect(applyPullRequestState({ verdict: 'awaiting_merge' }, 'merged')).toEqual({ verdict: 'succeeded' });
  });

  test('PR merged → succeeded, but a red build is kept as a warning, not dropped', () => {
    const judged = judgeTaskFinished(event({ buildPassed: false }), 'merged');
    expect(applyPullRequestState(judged, 'merged')).toEqual({
      verdict: 'succeeded',
      warning: 'was merged by a human although the build failed on the pull request',
    });
  });
});

describe('selectBase: where a dependent starts', () => {
  test('no predecessors → the default branch', () => {
    expect(selectBase([], 'pr_green', 'main')).toEqual({ ok: true, baseBranch: 'main', mergeBranches: [] });
  });

  test('pr_green, one predecessor → stacked on its branch', () => {
    expect(selectBase([row('a', 'bgagent/a')], 'pr_green', 'main')).toEqual({ ok: true, baseBranch: 'bgagent/a', mergeBranches: [] });
  });

  test('pr_green, two predecessors → default branch, merging both', () => {
    expect(selectBase([row('c', 'bgagent/c'), row('b', 'bgagent/b')], 'pr_green', 'main'))
      .toEqual({ ok: true, baseBranch: 'main', mergeBranches: ['bgagent/b', 'bgagent/c'] });
  });

  test('merged → always the default branch, which already contains the predecessors', () => {
    expect(selectBase([row('a', 'bgagent/a'), row('b', 'bgagent/b')], 'merged', 'main'))
      .toEqual({ ok: true, baseBranch: 'main', mergeBranches: [] });
  });

  test('a predecessor with no branch is an error, not silently dropped (ABCA drops it)', () => {
    expect(selectBase([row('a', 'bgagent/a'), row('b')], 'pr_green', 'main')).toMatchObject({ ok: false });
  });
});
