import { compareRuns, ratchetResult, workspaceRunFromJest, type TestReport, type WorkspaceRun } from '../src/test-ratchet';

const ws = (overrides: Partial<WorkspaceRun> = {}): WorkspaceRun => ({
  total: 3,
  skipped: 0,
  testIds: ['test/a.test.ts › a works', 'test/a.test.ts › a fails cleanly', 'test/b.test.ts › b works'],
  linesPct: 90,
  ...overrides,
});
const report = (workspaces: Record<string, WorkspaceRun>): TestReport => ({ workspaces });
const TOL = 0.5;
const NO_APPROVAL = { valid: false as const, reason: 'no "test-removal-approved" label' };

describe('compareRuns', () => {
  test('an unchanged suite has no findings', () => {
    expect(compareRuns(report({ e1: ws() }), report({ e1: ws() }), TOL)).toEqual({ findings: [], removedTests: [] });
  });

  test('adding tests is fine', () => {
    const head = ws({ total: 4, testIds: [...ws().testIds, 'test/c.test.ts › c'] });
    expect(compareRuns(report({ e1: ws() }), report({ e1: head }), TOL).findings).toEqual([]);
  });

  test('deleting a test is a finding, and the missing test is named', () => {
    const head = ws({ total: 2, testIds: ws().testIds.slice(0, 2) });
    const result = compareRuns(report({ e1: ws() }), report({ e1: head }), TOL);
    expect(result.findings).toEqual([{ workspace: 'e1', problem: 'tests went from 3 to 2' }]);
    expect(result.removedTests).toEqual(['e1: test/b.test.ts › b works']);
  });

  test('skipping a test keeps the count but is still a finding', () => {
    // Jest counts a skipped test in numTotalTests, so the count alone misses it.
    const result = compareRuns(report({ e1: ws() }), report({ e1: ws({ skipped: 1 }) }), TOL);
    expect(result.findings).toEqual([{ workspace: 'e1', problem: 'skipped or todo tests went from 0 to 1' }]);
  });

  test('a coverage drop within the tolerance is fine; beyond it is a finding', () => {
    expect(compareRuns(report({ e1: ws() }), report({ e1: ws({ linesPct: 89.6 }) }), TOL).findings).toEqual([]);
    expect(compareRuns(report({ e1: ws() }), report({ e1: ws({ linesPct: 85 }) }), TOL).findings[0].problem).toContain('line coverage fell from 90.00% to 85.00%');
  });

  test('coverage that disappears (e.g. coverage turned off) is a finding', () => {
    expect(compareRuns(report({ e1: ws() }), report({ e1: ws({ linesPct: null }) }), TOL).findings[0].problem).toContain('not on this PR');
  });

  test('removing a whole workspace is a finding', () => {
    const result = compareRuns(report({ e1: ws(), j1: ws() }), report({ e1: ws() }), TOL);
    expect(result.findings).toEqual([{ workspace: 'j1', problem: 'workspace removed, taking 3 tests with it' }]);
  });

  test('a new workspace with low coverage does not count against the others', () => {
    const result = compareRuns(report({ e1: ws() }), report({ e1: ws(), d2: ws({ linesPct: 20 }) }), TOL);
    expect(result.findings).toEqual([]);
  });

  test('a renamed test keeps the count: no finding, but it is listed for the reviewer', () => {
    const head = ws({ testIds: ['test/a.test.ts › a works', 'test/a.test.ts › a fails cleanly', 'test/b.test.ts › b still works'] });
    const result = compareRuns(report({ e1: ws() }), report({ e1: head }), TOL);
    expect(result.findings).toEqual([]);
    expect(result.removedTests).toEqual(['e1: test/b.test.ts › b works']);
  });
});

describe('ratchetResult', () => {
  const weaker = compareRuns(report({ e1: ws() }), report({ e1: ws({ total: 2, testIds: ws().testIds.slice(0, 2) }) }), TOL);

  test('a weaker suite without approval is blocked, with the way to clear it', () => {
    const result = ratchetResult(weaker, NO_APPROVAL, 'test-removal-approved');
    expect(result.status).toBe('blocked');
    expect(result.details.join('\n')).toContain('"test-removal-approved"');
  });

  test('a weaker suite with approval passes and records who accepted it', () => {
    expect(ratchetResult(weaker, { valid: true, by: 'nityameh' }, 'test-removal-approved')).toMatchObject({
      status: 'pass',
      summary: expect.stringContaining('accepted by nityameh'),
    });
  });

  test('an unchanged suite passes without approval', () => {
    expect(ratchetResult({ findings: [], removedTests: [] }, NO_APPROVAL, 'x').status).toBe('pass');
  });
});

describe('workspaceRunFromJest', () => {
  const jest = {
    numTotalTests: 3,
    numPendingTests: 1,
    numTodoTests: 1,
    testResults: [
      { name: '/repo/e1/test/a.test.ts', assertionResults: [{ fullName: 'a works' }, { fullName: 'a skipped' }] },
      { name: 'C:\\repo\\e1\\test\\b.test.ts', assertionResults: [{ fullName: 'b todo' }] },
    ],
  };

  test('reads counts, skipped + todo, relative test ids and line coverage', () => {
    const run = workspaceRunFromJest(jest, '/repo/e1', { total: { lines: { pct: 87.5 } } });
    expect(run).toEqual({ total: 3, skipped: 2, linesPct: 87.5, testIds: ['test/a.test.ts › a works', 'test/a.test.ts › a skipped', 'C:/repo/e1/test/b.test.ts › b todo'] });
  });

  test('Windows paths are made relative too', () => {
    expect(workspaceRunFromJest(jest, 'C:\\repo\\e1', null).testIds[2]).toBe('test/b.test.ts › b todo');
  });

  test('"Unknown" coverage (no lines found) is treated as not measured', () => {
    expect(workspaceRunFromJest(jest, '/repo/e1', { total: { lines: { pct: 'Unknown' } } }).linesPct).toBeNull();
  });
});
