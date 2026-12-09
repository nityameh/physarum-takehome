/**
 * Guardrail gate: an agent must not change its own guardrails without a human.
 *
 * "Guardrails" are the files that tell an agent how to behave (AGENTS.md,
 * CLAUDE.md, .claude/) and the files that check it (CI workflows, scanner
 * config, this gate's own code). An agent that can edit them can weaken them:
 * delete a check, add a scanner exception, or rewrite its own rules.
 *
 * ABCA already names these files in `.github/CODEOWNERS` (admin team only).
 * CODEOWNERS asks for an owner's review on *every* PR, human or agent, and
 * only blocks a merge if branch protection requires code-owner review. This
 * gate is the agent-specific half: a red check, on the PR, that says which
 * files tripped it and what clears it.
 */

import { agentSignals } from './agent-pr';
import { findLabelApproval } from './approval';
import { firstMatch } from './glob';
import type { ChangedFile, GateResult, GatesConfig, LabelEvent, PullRequestFacts } from './types';

export interface ProtectedPathsInput {
  pr: PullRequestFacts;
  files: readonly ChangedFile[];
  /** True when the file list may be incomplete (the GitHub API stops at 3000 files). */
  filesTruncated: boolean;
  labelEvents: readonly LabelEvent[];
  config: GatesConfig;
}

/** Each protected path the PR touches, with the pattern that matched it. */
export function touchedProtectedPaths(files: readonly ChangedFile[], patterns: readonly string[]): string[] {
  const hits: string[] = [];
  for (const f of files) {
    for (const path of [f.path, f.previousPath]) {
      if (!path) continue;
      const pattern = firstMatch(path, patterns);
      if (pattern && !hits.some((h) => h.startsWith(`${path} `))) hits.push(`${path} (matches ${pattern})`);
    }
  }
  return hits;
}

export function checkProtectedPaths(input: ProtectedPathsInput): GateResult {
  const { pr, files, filesTruncated, labelEvents, config } = input;
  const signals = agentSignals(pr, config.agent);
  if (signals.length === 0) {
    return {
      status: 'pass',
      summary: 'Not an agent pull request: this gate does not apply (CODEOWNERS still does).',
      details: [],
    };
  }

  const touched = touchedProtectedPaths(files, config.protectedPaths);
  const agentLine = `Agent pull request (${signals.join(', ')}).`;
  if (touched.length === 0 && !filesTruncated) {
    return { status: 'pass', summary: `${agentLine} No protected files changed.`, details: [] };
  }

  // Fail closed: if GitHub could not list every file, assume a protected one is among them.
  const why = touched.length > 0 ? touched : ['the file list was truncated by the GitHub API, so the gate cannot prove no protected file changed'];
  const approval = findLabelApproval(pr, labelEvents, config.guardrailApprovalLabel, config.approvers);
  if (approval.valid) {
    return {
      status: 'pass',
      summary: `${agentLine} Protected files changed, approved by ${approval.by}.`,
      details: why,
    };
  }
  return {
    status: 'blocked',
    summary: `${agentLine} It changes protected files and has no valid approval: ${approval.reason}.`,
    details: [
      ...why,
      `To clear: an approver (${config.approvers.join(', ')}) reviews these files, then adds the "${config.guardrailApprovalLabel}" label.`,
    ],
  };
}
