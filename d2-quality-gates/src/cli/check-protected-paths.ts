/**
 * Guardrail gate entry point. Runs in .github/workflows/guardrails.yml on
 * `pull_request_target`, from the BASE branch's checkout: the PR's own code
 * never runs here, so a PR cannot change the rule that judges it.
 */

import { GitHubClient, readPullRequestEvent, requireEnv } from '../github';
import { checkProtectedPaths } from '../protected-paths';
import { loadConfig, publish } from '../report';

async function main(): Promise<number> {
  const config = loadConfig();
  const pr = readPullRequestEvent(requireEnv('GITHUB_EVENT_PATH'));
  const gh = new GitHubClient(requireEnv('GITHUB_TOKEN'), requireEnv('GITHUB_REPOSITORY'));

  // New commits make both approvals stale. Remove the labels so the PR page
  // shows the truth; the decision below already ignores them on `synchronize`.
  if (pr.action === 'synchronize') {
    for (const label of [config.guardrailApprovalLabel, config.testRemovalApprovalLabel]) {
      if (pr.labels.includes(label)) {
        await gh.removeLabel(pr.number, label);
        console.log(`Removed stale "${label}" label after new commits.`);
      }
    }
  }

  const [{ files, truncated }, labelEvents] = await Promise.all([gh.listFiles(pr.number), gh.listLabelEvents(pr.number)]);
  const result = checkProtectedPaths({ pr, files, filesTruncated: truncated, labelEvents, config });
  return publish('Protected guardrail files', result);
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    // Fail closed: if the gate cannot decide, the check is red.
    console.error(err);
    process.exit(1);
  },
);
