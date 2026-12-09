/** Shapes shared by the gates. Kept free of GitHub SDK types on purpose. */

export interface GatesConfig {
  /** Files an agent must not change without a human's approval. */
  protectedPaths: string[];
  /** How to recognise a pull request opened by a coding agent. Any match counts. */
  agent: {
    /** ABCA names agent branches `bgagent/{taskId}/{slug}` (cdk/src/handlers/shared/gateway.ts:86-94). */
    branchPrefixes: string[];
    labels: string[];
    authors: string[];
  };
  /** GitHub logins whose label counts as an approval. */
  approvers: string[];
  guardrailApprovalLabel: string;
  testRemovalApprovalLabel: string;
  /** Allowed drop in line coverage, in percentage points, before the ratchet fails. */
  coverageTolerancePct: number;
}

/** The facts about a pull request that the gates read. */
export interface PullRequestFacts {
  number: number;
  author: string;
  headRef: string;
  headSha: string;
  labels: string[];
  /**
   * The webhook action that started this run. `synchronize` means new commits
   * were pushed: any approval given before them is stale.
   */
  action: string;
}

/** One `labeled` / `unlabeled` entry from the issue events API, oldest first. */
export interface LabelEvent {
  event: 'labeled' | 'unlabeled';
  label: string;
  actor: string;
  createdAt: string;
}

/** A changed file. A rename reports both paths: moving a protected file away is a change to it. */
export interface ChangedFile {
  path: string;
  previousPath?: string;
}

export type GateResult =
  | { status: 'pass'; summary: string; details: string[] }
  | { status: 'blocked'; summary: string; details: string[] };
