import type { LabelEvent, PullRequestFacts } from './types';

export type Approval =
  | { valid: true; by: string; at: string }
  | { valid: false; reason: string };

/**
 * Has a human approver signed off on the current commits, by adding `label`?
 *
 * Why a label and not a GitHub review: the protected-path gate runs on
 * `pull_request_target`, so it always runs the base branch's code and a PR
 * cannot rewrite the check that judges it. `pull_request_target` fires on
 * `labeled` but not on reviews; a `pull_request_review` run would use the
 * PR's own copy of the workflow. ABCA's auto-approve workflow makes the same
 * choice (`.github/workflows/auto-approve.yml`, trigger `labeled` only).
 *
 * Rules:
 *   1. The latest event for the label must be `labeled` (not later removed).
 *   2. The person who added it must be an approver.
 *   3. They must not be the PR's author: nobody approves their own change.
 *   4. On a `synchronize` run (new commits pushed) any label is stale: it was
 *      added before the commits this run is checking. The approver re-adds it.
 *      GitHub records checks per commit, so the new commit's check stays red
 *      until that happens. ABCA's Mergify rule "Dismiss stale approvals when
 *      new commits are pushed" enforces the same idea for reviews.
 */
export function findLabelApproval(
  pr: PullRequestFacts,
  events: readonly LabelEvent[],
  label: string,
  approvers: readonly string[],
): Approval {
  if (!pr.labels.includes(label)) return { valid: false, reason: `no "${label}" label` };
  if (pr.action === 'synchronize') {
    return { valid: false, reason: `"${label}" was added before the latest push; an approver must remove and re-add it` };
  }
  const latest = [...events].reverse().find((e) => e.label === label);
  if (!latest || latest.event !== 'labeled') {
    return { valid: false, reason: `cannot tell who added "${label}"` };
  }
  if (!approvers.includes(latest.actor)) {
    return { valid: false, reason: `"${label}" was added by ${latest.actor}, who is not an approver` };
  }
  if (latest.actor === pr.author) {
    return { valid: false, reason: `"${label}" was added by the PR's own author (${latest.actor})` };
  }
  return { valid: true, by: latest.actor, at: latest.createdAt };
}
