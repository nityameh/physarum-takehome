/** Public surface of the E1 module. */
export * from './types';
export { validateGraph } from './graph';
export type { GraphNode, GraphValidation } from './graph';
export { InMemoryPlanStore } from './store';
export type { PlanStore, RowCondition, RowPatch } from './store';
export type { Clock, ContinueTaskRequest, CreateTaskRequest, LaunchResult, TaskLauncher, TaskStatusReader } from './ports';
export { systemClock } from './ports';
export { applyPullRequestState, judgeTaskFinished } from './finish-rule';
export { selectBase } from './base-branch';
export { releaseTask, releaseUnblocked, skipDependents } from './release';
export type { Deps, ReleaseOutcome } from './release';
export { handleEvent } from './reconciler';
export type { EventResult } from './reconciler';
export { sweep } from './sweep';
export type { SweepDeps, SweepReport } from './sweep';
export { cancelPlan, getPlan, retryTask, submitPlan } from './plan-api';
export type { ApiResponse, PlanSummary } from './plan-api';
