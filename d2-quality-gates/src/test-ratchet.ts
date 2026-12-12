/**
 * Test ratchet: a pull request must not make the test suite weaker.
 *
 * The cheapest way for an agent to turn a red build green is to delete,
 * skip or empty the failing test. The build check then passes, and the
 * PR looks trustworthy. The ratchet compares the test run on the base
 * branch with the run on the PR and fails if, in any workspace that exists
 * on both:
 *   - the number of tests went down,
 *   - more tests are skipped or marked todo,
 *   - line coverage dropped by more than the tolerance,
 * or if a workspace that had tests is gone.
 *
 * It applies to every PR, human or agent: a human deleting tests deserves
 * the same question. A human approver can accept the drop with a label.
 *
 * Known limit: replacing a real test with a trivial one keeps the count and
 * may keep coverage. Counting is a cheap first line, not proof of test quality.
 */

import type { GateResult } from './types';

/** One workspace's test run, built from Jest's `--json` output and coverage summary. */
export interface WorkspaceRun {
  total: number;
  /** Jest's `numPendingTests` + `numTodoTests`: `it.skip`, `xit`, `it.todo`. */
  skipped: number;
  /** Each test as `<file relative to the workspace> › <full name>`. */
  testIds: string[];
  /** Line coverage in percent, or null when no coverage summary was produced. */
  linesPct: number | null;
}

export interface TestReport {
  workspaces: Record<string, WorkspaceRun>;
}

export interface RatchetFinding {
  workspace: string;
  problem: string;
}

/** Compares two runs. Returns the findings that weaken the suite, plus the removed test ids for the log. */
export function compareRuns(
  base: TestReport,
  head: TestReport,
  coverageTolerancePct: number,
): { findings: RatchetFinding[]; removedTests: string[] } {
  const findings: RatchetFinding[] = [];
  const removedTests: string[] = [];

  for (const [ws, b] of Object.entries(base.workspaces)) {
    const h = head.workspaces[ws];
    if (!h) {
      if (b.total > 0) findings.push({ workspace: ws, problem: `workspace removed, taking ${b.total} tests with it` });
      continue;
    }
    if (h.total < b.total) {
      findings.push({ workspace: ws, problem: `tests went from ${b.total} to ${h.total}` });
    }
    if (h.skipped > b.skipped) {
      findings.push({ workspace: ws, problem: `skipped or todo tests went from ${b.skipped} to ${h.skipped}` });
    }
    if (b.linesPct !== null && h.linesPct === null) {
      findings.push({ workspace: ws, problem: 'coverage was measured on the base branch but not on this PR' });
    } else if (b.linesPct !== null && h.linesPct !== null && h.linesPct < b.linesPct - coverageTolerancePct) {
      findings.push({
        workspace: ws,
        problem: `line coverage fell from ${b.linesPct.toFixed(2)}% to ${h.linesPct.toFixed(2)}% (tolerance ${coverageTolerancePct} points)`,
      });
    }
    const headIds = new Set(h.testIds);
    for (const id of b.testIds) if (!headIds.has(id)) removedTests.push(`${ws}: ${id}`);
  }
  // A new workspace (in head only) can only add tests, so it is never a finding.
  return { findings, removedTests };
}

export function ratchetResult(
  comparison: { findings: RatchetFinding[]; removedTests: string[] },
  approval: { valid: true; by: string } | { valid: false; reason: string },
  approvalLabel: string,
): GateResult {
  const { findings, removedTests } = comparison;
  const removedLines = removedTests.length > 0
    ? [`Tests on the base branch that are missing here (renamed or removed): ${removedTests.length}`, ...removedTests.map((t) => `  - ${t}`)]
    : [];
  if (findings.length === 0) {
    return { status: 'pass', summary: 'The test suite is not weaker than on the base branch.', details: removedLines };
  }
  const problems = findings.map((f) => `${f.workspace}: ${f.problem}`);
  if (approval.valid) {
    return {
      status: 'pass',
      summary: `The test suite is weaker than on the base branch; accepted by ${approval.by}.`,
      details: [...problems, ...removedLines],
    };
  }
  return {
    status: 'blocked',
    summary: `The test suite is weaker than on the base branch, and the drop is not approved (${approval.reason}).`,
    details: [
      ...problems,
      ...removedLines,
      `To clear: restore the tests, or have an approver add the "${approvalLabel}" label if the drop is intended.`,
    ],
  };
}

/** The parts of Jest's `--json` output this module reads. */
export interface JestJson {
  numTotalTests: number;
  numPendingTests: number;
  numTodoTests: number;
  testResults: { name: string; assertionResults: { fullName: string }[] }[];
}

/** Builds one workspace's run from Jest's JSON and (optionally) its coverage summary. */
export function workspaceRunFromJest(
  jest: JestJson,
  workspaceDir: string,
  coverageSummary: { total?: { lines?: { pct?: number | string } } } | null,
): WorkspaceRun {
  const root = workspaceDir.replace(/\\/g, '/').replace(/\/$/, '');
  const testIds: string[] = [];
  for (const file of jest.testResults) {
    const abs = file.name.replace(/\\/g, '/');
    const rel = abs.startsWith(`${root}/`) ? abs.slice(root.length + 1) : abs;
    for (const a of file.assertionResults) testIds.push(`${rel} › ${a.fullName}`);
  }
  // Jest's summary writes "Unknown" as the pct when no lines were found.
  const pct = coverageSummary?.total?.lines?.pct;
  return {
    total: jest.numTotalTests,
    skipped: jest.numPendingTests + jest.numTodoTests,
    testIds,
    linesPct: typeof pct === 'number' ? pct : null,
  };
}
