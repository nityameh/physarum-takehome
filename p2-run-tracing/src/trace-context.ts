/**
 * One trace id from the API to the PR.
 *
 * ABCA today: the trace starts inside the agent container. X-Ray on the
 * Lambdas is off (cdk/src/stacks/agent.ts:1036-1038), orchestrator events
 * carry only user_id and repo (EventCorrelation, orchestrator.ts:281), and the
 * AgentCore invoke payload carries no trace context (agentcore-strategy.ts:57-64).
 *
 * The fix: the API creates the trace, and every async payload carries it as a
 * W3C `traceparent` string (https://www.w3.org/TR/trace-context/). OTEL's
 * propagators read the same format, so the agent's existing spans can join it.
 */

import type { IdSource, Logger } from './ports';

export interface TraceContext {
  /** 32 lowercase hex chars. */
  readonly traceId: string;
  /** 16 lowercase hex chars: the span that will be the parent of the next hop. */
  readonly spanId: string;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const ALL_ZERO = /^0+$/;

/**
 * Parse a W3C traceparent. Returns null for anything malformed, including the
 * all-zero ids the spec declares invalid, so a bad header starts a new trace
 * instead of silently joining a fake one.
 */
export function parseTraceparent(header: string | null | undefined): TraceContext | null {
  if (!header) return null;
  const m = TRACEPARENT.exec(header.trim());
  if (!m) return null;
  const [, traceId, spanId] = m as unknown as [string, string, string];
  if (ALL_ZERO.test(traceId) || ALL_ZERO.test(spanId)) return null;
  return { traceId, spanId };
}

/** Flags 01 = sampled: we keep every run record (sampling would drop the run a user complains about). */
export function formatTraceparent(ctx: TraceContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-01`;
}

export function newSpanId(ids: IdSource): string {
  let id = ids.hex(8);
  while (ALL_ZERO.test(id)) id = ids.hex(8);
  return id;
}

export function newTraceId(ids: IdSource): string {
  let id = ids.hex(16);
  while (ALL_ZERO.test(id)) id = ids.hex(16);
  return id;
}

/** Where a hop's span hangs in the tree. */
export interface Incoming {
  readonly traceId: string;
  /** null when this hop starts the trace. */
  readonly parentSpanId: string | null;
  /** false when the hop expected a trace context and did not get one. */
  readonly continued: boolean;
}

/**
 * Join the incoming trace, or start a new one.
 *
 * - At the edge (`isEdge`), starting a trace is normal: the client sent none.
 * - Anywhere else, a missing context means a link in the chain is broken (an
 *   old orchestrator, a payload that dropped the field). We still start a
 *   trace, so the hop is recorded, but we log a warning so the break is visible
 *   instead of the path silently splitting in two.
 */
export function continueOrStart(
  header: string | null | undefined,
  opts: { ids: IdSource; logger: Logger; hop: string; taskId: string; isEdge: boolean },
): Incoming {
  const parsed = parseTraceparent(header);
  if (parsed) return { traceId: parsed.traceId, parentSpanId: parsed.spanId, continued: true };
  if (!opts.isEdge) {
    opts.logger.warn('trace context missing or invalid; starting a new trace', {
      hop: opts.hop,
      task_id: opts.taskId,
      received: header ?? null,
    });
  }
  return { traceId: newTraceId(opts.ids), parentSpanId: null, continued: opts.isEdge };
}
