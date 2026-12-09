/**
 * Test ratchet entry point.
 *
 *   tsx src/cli/check-test-ratchet.ts <base-report.json> <head-report.json>
 *
 * In CI it reads the PR's labels and their history to honour an approval.
 * Locally (no GITHUB_EVENT_PATH) it only compares, with no approval possible.
 */

import { readFileSync } from 'node:fs';
import { findLabelApproval } from '../approval';
import { GitHubClient, readPullRequestEvent, requireEnv } from '../github';
import { loadConfig, publish } from '../report';
import { compareRuns, ratchetResult, type TestReport } from '../test-ratchet';

async function main(): Promise<number> {
  const [basePath, headPath] = process.argv.slice(2);
  if (!basePath || !headPath) {
    console.error('usage: check-test-ratchet.ts <base-report.json> <head-report.json>');
    return 2;
  }
  const config = loadConfig();
  const base = JSON.parse(readFileSync(basePath, 'utf8')) as TestReport;
  const head = JSON.parse(readFileSync(headPath, 'utf8')) as TestReport;
  const comparison = compareRuns(base, head, config.coverageTolerancePct);

  let approval: { valid: true; by: string } | { valid: false; reason: string } = { valid: false, reason: 'not running on a pull request' };
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (comparison.findings.length > 0 && eventPath) {
    const pr = readPullRequestEvent(eventPath);
    const gh = new GitHubClient(requireEnv('GITHUB_TOKEN'), requireEnv('GITHUB_REPOSITORY'));
    approval = findLabelApproval(pr, await gh.listLabelEvents(pr.number), config.testRemovalApprovalLabel, config.approvers);
  }
  return publish('Test ratchet', ratchetResult(comparison, approval, config.testRemovalApprovalLabel));
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
