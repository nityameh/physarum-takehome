/**
 * Shape validation for `POST /v1/plans`. Graph validity (cycles, missing
 * dependencies, duplicates) is checked separately by graph.ts, so there is one
 * place that decides what a valid graph is.
 */

import type { FinishOn } from './types';

/** Each task is an agent run with its own budget, so a plan multiplies spend. Keep it bounded. */
export const MAX_PLAN_TASKS = 20;

/**
 * A key becomes part of the task's idempotency key: `plan_<32 hex>_<key>_a<n>`.
 * ABCA's createTaskCore accepts `[a-zA-Z0-9_-]{1,128}`, and 40 characters keeps
 * the whole key well inside that. No `_`, so a key can never be confused with
 * the separator.
 */
export const TASK_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_TITLE = 200;
/** Leaves room in ABCA's 10,000-character task description for the shared plan context. */
const MAX_TASK_DESCRIPTION = 8_000;
const MAX_PLAN_DESCRIPTION = 2_000;

export interface PlanTaskInput {
  readonly key: string;
  readonly title?: string;
  readonly description: string;
  readonly depends_on?: readonly string[];
}

export interface SubmitPlanRequest {
  readonly repo: string;
  readonly finish_on?: FinishOn;
  readonly title?: string;
  readonly description?: string;
  readonly tasks: readonly PlanTaskInput[];
}

export type RequestValidation =
  | { readonly ok: true; readonly request: SubmitPlanRequest }
  | { readonly ok: false; readonly message: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const optionalString = (v: unknown, max: number): boolean => v === undefined || (typeof v === 'string' && v.length <= max);

export function parseSubmitPlanRequest(body: unknown): RequestValidation {
  if (!isObject(body)) return { ok: false, message: 'Request body must be a JSON object.' };

  if (typeof body.repo !== 'string' || !REPO_PATTERN.test(body.repo)) {
    return { ok: false, message: "'repo' must be in 'owner/repo' format." };
  }
  if (body.finish_on !== undefined && body.finish_on !== 'pr_green' && body.finish_on !== 'merged') {
    return { ok: false, message: "'finish_on' must be 'pr_green' or 'merged'." };
  }
  if (!optionalString(body.title, MAX_TITLE)) {
    return { ok: false, message: `'title' must be a string of at most ${MAX_TITLE} characters.` };
  }
  if (!optionalString(body.description, MAX_PLAN_DESCRIPTION)) {
    return { ok: false, message: `'description' must be a string of at most ${MAX_PLAN_DESCRIPTION} characters.` };
  }
  if (!Array.isArray(body.tasks) || body.tasks.length === 0) {
    return { ok: false, message: "'tasks' must be a non-empty array." };
  }
  if (body.tasks.length > MAX_PLAN_TASKS) {
    return { ok: false, message: `A plan can have at most ${MAX_PLAN_TASKS} tasks.` };
  }

  for (const [i, task] of body.tasks.entries()) {
    const at = `tasks[${i}]`;
    if (!isObject(task)) return { ok: false, message: `${at} must be an object.` };
    if (typeof task.key !== 'string' || !TASK_KEY_PATTERN.test(task.key)) {
      return { ok: false, message: `${at}.key must be 1-40 lowercase letters, digits or '-', starting with a letter or digit.` };
    }
    if (typeof task.description !== 'string' || task.description.trim() === '' || task.description.length > MAX_TASK_DESCRIPTION) {
      return { ok: false, message: `${at}.description is required and must be at most ${MAX_TASK_DESCRIPTION} characters.` };
    }
    if (!optionalString(task.title, MAX_TITLE)) {
      return { ok: false, message: `${at}.title must be a string of at most ${MAX_TITLE} characters.` };
    }
    if (task.depends_on !== undefined
      && !(Array.isArray(task.depends_on) && task.depends_on.every((d) => typeof d === 'string'))) {
      return { ok: false, message: `${at}.depends_on must be an array of task keys.` };
    }
  }

  return { ok: true, request: body as unknown as SubmitPlanRequest };
}
