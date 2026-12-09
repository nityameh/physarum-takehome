/**
 * The edges of this module: everything it needs from the rest of the platform.
 *
 * Each interface maps to one real ABCA function. Plugging this module into ABCA
 * means writing one small adapter per interface; the scheduling logic does not
 * change. Tests and the demo use the in-memory fakes in `fakes.ts`.
 */

import type { TaskFinishedEvent } from './types';

/** A request to start a NEW coding task. ABCA: the body passed to `createTaskCore`. */
export interface CreateTaskRequest {
  readonly repo: string;
  readonly description: string;
  /** The branch to start from: the default branch, or a predecessor's branch (stacked). */
  readonly baseBranch: string;
  /** Predecessor branches to merge in first (fan-in). ABCA: `orchestration_merge_branches`. */
  readonly mergeBranches: readonly string[];
  /**
   * Same key → same task. Must be honoured by the launcher. It is the second
   * guard against a duplicate start; the conditional claim is the first.
   */
  readonly idempotencyKey: string;
  readonly ownerId: string;
}

/** A request to continue on an EXISTING pull request. ABCA: the `coding/pr-iteration-v1` workflow. */
export interface ContinueTaskRequest {
  readonly repo: string;
  readonly description: string;
  readonly branchName: string;
  readonly prNumber: number;
  readonly idempotencyKey: string;
  readonly ownerId: string;
}

export type LaunchResult =
  | { readonly kind: 'created'; readonly taskId: string; readonly branchName: string }
  /** Worth retrying later (ABCA: a 5xx from createTaskCore). */
  | { readonly kind: 'transient_error'; readonly message: string }
  /** Will fail the same way every time (ABCA: guardrail block, repo not onboarded, validation). */
  | { readonly kind: 'permanent_error'; readonly message: string };

/**
 * Starts coding tasks. ABCA: `createTaskCore` in
 * cdk/src/handlers/shared/create-task-core.ts. Every task it starts still goes
 * through ABCA's per-task checks (onboarding, budget, guardrail, concurrency).
 */
export interface TaskLauncher {
  create(req: CreateTaskRequest): Promise<LaunchResult>;
  continueOnPr(req: ContinueTaskRequest): Promise<LaunchResult>;
}

/**
 * Reads a task's current state. Used only by the sweep, to recover a finished
 * task whose event was lost. ABCA: a GetItem on the TaskTable.
 */
export interface TaskStatusReader {
  get(taskId: string): Promise<TaskFinishedEvent | 'running' | undefined>;
}

/** Injected so tests control time (the sweep's stuck-claim timeout). */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };
