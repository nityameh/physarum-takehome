/**
 * Runs Jest in every workspace of a checkout and writes one TestReport.
 *
 *   tsx src/cli/test-report.ts <repo-dir> <out.json>
 *
 * It reads the checkout's own package.json, so it works on a base branch that
 * predates this gate. Each run writes to a fresh temp folder; failing tests do
 * not stop the report (the normal CI test job reports failures).
 */

import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type JestJson, type TestReport, workspaceRunFromJest } from '../test-ratchet';

function main(): void {
  const [repoArg, outArg] = process.argv.slice(2);
  if (!repoArg || !outArg) {
    console.error('usage: test-report.ts <repo-dir> <out.json>');
    process.exit(2);
  }
  const repo = resolve(repoArg);
  const root = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { workspaces?: string[] };
  const report: TestReport = { workspaces: {} };

  for (const ws of root.workspaces ?? []) {
    const dir = join(repo, ws);
    const pkgPath = join(dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
    if (!pkg.scripts?.test?.includes('jest')) continue;

    const tmp = mkdtempSync(join(tmpdir(), 'ratchet-'));
    const jsonOut = join(tmp, 'jest.json');
    const coverageDir = join(tmp, 'coverage');
    // The checkout's own Jest (npm workspaces hoist it to the root), called
    // through node so it works the same on Linux runners and Windows.
    const jestBin = join(repo, 'node_modules', 'jest', 'bin', 'jest.js');
    try {
      execSync(
        `node "${jestBin}" --json --outputFile="${jsonOut}" --coverage --coverageReporters=json-summary --coverageDirectory="${coverageDir}"`,
        { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] },
      );
    } catch {
      // Non-zero exit = a test failed. The JSON is still written; read it below.
    }
    if (!existsSync(jsonOut)) throw new Error(`${ws}: Jest wrote no report; cannot compare`);
    const jest = JSON.parse(readFileSync(jsonOut, 'utf8')) as JestJson;
    const summaryPath = join(coverageDir, 'coverage-summary.json');
    const summary = existsSync(summaryPath) ? JSON.parse(readFileSync(summaryPath, 'utf8')) : null;
    report.workspaces[ws] = workspaceRunFromJest(jest, dir, summary);
    const r = report.workspaces[ws];
    console.log(`${ws}: ${r.total} tests, ${r.skipped} skipped, lines ${r.linesPct ?? 'n/a'}%`);
  }

  writeFileSync(outArg, JSON.stringify(report, null, 2));
}

main();
