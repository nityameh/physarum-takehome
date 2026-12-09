/**
 * Where does a dependent task start? This follows from what "finished" means.
 *
 * ABCA equivalent: `selectBaseBranch` in
 * cdk/src/handlers/shared/orchestration-base-branch.ts:73-93.
 *
 * | finish_on | predecessors | starts from                | merges in            |
 * |-----------|--------------|----------------------------|----------------------|
 * | any       | none         | default branch             | nothing              |
 * | merged    | any          | default branch (has A)     | nothing              |
 * | pr_green  | one          | the predecessor's branch   | nothing (a "stack")  |
 * | pr_green  | two or more  | default branch             | every predecessor    |
 *
 * Deliberate difference from ABCA: a predecessor with no recorded branch is an
 * error here. ABCA filters it out (`b.length > 0`), so one arm of a diamond can
 * silently disappear and the dependent never sees that arm's code.
 */

import type { FinishOn, PlanTaskRow } from './types';

export type BaseSelection =
  | { readonly ok: true; readonly baseBranch: string; readonly mergeBranches: readonly string[] }
  | { readonly ok: false; readonly reason: string };

export function selectBase(
  predecessors: readonly PlanTaskRow[],
  finishOn: FinishOn,
  defaultBranch: string,
): BaseSelection {
  if (predecessors.length === 0 || finishOn === 'merged') {
    return { ok: true, baseBranch: defaultBranch, mergeBranches: [] };
  }

  const missing = predecessors.filter((p) => !p.branchName).map((p) => p.key);
  if (missing.length > 0) {
    return { ok: false, reason: `predecessor(s) ${missing.join(', ')} have no branch to build on` };
  }

  const branches = [...new Set(predecessors.map((p) => p.branchName as string))].sort();
  if (branches.length === 1) {
    return { ok: true, baseBranch: branches[0] as string, mergeBranches: [] };
  }
  return { ok: true, baseBranch: defaultBranch, mergeBranches: branches };
}
