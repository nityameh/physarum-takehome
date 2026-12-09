/**
 * Scheduled backstop. Runs every few minutes and repairs what a lost event left behind.
 *
 * ABCA equivalent: cdk/src/handlers/reconcile-stranded-orchestrations.ts. Its
 * header records why it exists: a child completed while the reconciler was out
 * of memory, the stream event was gone, and the dependent stayed blocked until
 * someone nudged it by hand.
 *
 * The sweep is NOT the main path. Events are. The sweep only re-derives truth
 * from stored state, using the same functions the reconciler uses, so running it
 * at any time (even while the reconciler is running) is safe.
 *
 * It repairs three things:
 *   1. A claim stuck in `releasing` (the releaser crashed between claim and settle)
 *      → back to `ready`. If the task WAS created before the crash, the
 *      idempotency key makes the next release return that same task.
 *   2. A `released` row whose task has finished, but whose event never arrived
 *      → apply the finish as if the event had arrived.
 *   3. A `ready`/`blocked` row whose dependencies all succeeded → release it.
 */

import type { TaskStatusReader } from './ports';
import { handleEvent } from './reconciler';
import type { Deps, ReleaseOutcome } from './release';
import { releaseUnblocked } from './release';

export interface SweepDeps extends Deps {
  readonly taskStatus: TaskStatusReader;
  /** A claim older than this is treated as abandoned. Must be longer than a normal launch. */
  readonly claimTimeoutMs: number;
}

export interface SweepReport {
  readonly rolledBackClaims: readonly string[];
  readonly recoveredFinishes: readonly string[];
  readonly released: readonly ReleaseOutcome[];
}

export async function sweep(deps: SweepDeps): Promise<SweepReport> {
  const rolledBackClaims: string[] = [];
  const recoveredFinishes: string[] = [];
  const released: ReleaseOutcome[] = [];
  const nowMs = deps.clock.now().getTime();

  for (const planId of await deps.store.listActivePlanIds()) {
    for (const row of await deps.store.listRows(planId)) {
      // 1. Stuck claim.
      if (row.status === 'releasing' && row.claimedAt && nowMs - Date.parse(row.claimedAt) > deps.claimTimeoutMs) {
        const rolledBack = await deps.store.updateIf(planId, row.key, ['releasing'], {
          status: 'ready',
          claimedAt: undefined,
          updatedAt: deps.clock.now().toISOString(),
        });
        if (rolledBack) rolledBackClaims.push(`${planId}/${row.key}`);
      }

      // 2. Lost finish event.
      if (row.status === 'released' && row.taskId) {
        const state = await deps.taskStatus.get(row.taskId);
        if (state && state !== 'running') {
          const result = await handleEvent(deps, state);
          if (result.kind === 'applied') {
            recoveredFinishes.push(`${planId}/${row.key}`);
            released.push(...result.released);
          }
        }
      }
    }

    // 3. Anything now releasable (including the claims rolled back above).
    released.push(...(await releaseUnblocked(deps, planId)));
  }

  return { rolledBackClaims, recoveredFinishes, released };
}
