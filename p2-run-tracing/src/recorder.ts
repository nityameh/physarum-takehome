/**
 * Writes one record per hop. Never makes the task fail.
 *
 * Mirrors ABCA's _ProgressWriter (agent/src/progress_writer.py): best-effort,
 * fail-open, with a circuit breaker after 3 consecutive failures. Two things
 * are added:
 *
 * 1. Full bodies (prompts, tool outputs, answers) go to the BodyStore; the
 *    record keeps only {sha256, bytes, pointer}. ABCA keeps 200-char previews
 *    by default and full bodies only with --trace, which must be chosen before
 *    the run. Complaints arrive after the run.
 * 2. Any dropped record or body sets `incomplete`. The pipeline copies it onto
 *    the task as `telemetry_incomplete`, so an investigator knows the record
 *    has holes. In ABCA a tripped breaker is visible only in the agent's logs.
 */

import type { BodyStore, Clock, EventStore, IdSource, Logger } from './ports';
import { newSpanId } from './trace-context';
import type { TraceContext } from './trace-context';
import type { BodyRef, Hop, HopRecord } from './types';
import { sha256Hex } from './versions';

export interface RecorderDeps {
  readonly events: EventStore;
  readonly bodies: BodyStore;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly logger: Logger;
}

export interface RecorderBase {
  readonly task_id: string;
  readonly user_id: string;
  readonly repo: string;
  readonly replay_of?: string;
}

export type RecordFields = Pick<HopRecord, 'ids' | 'inputs' | 'tool' | 'versions' | 'cost' | 'details'>;

/** Same threshold as ABCA's _ProgressWriter._MAX_FAILURES. */
export const MAX_CONSECUTIVE_FAILURES = 3;

export class Recorder {
  private consecutiveFailures = 0;
  private breakerOpen = false;
  private _incomplete = false;
  private _dropped = 0;

  constructor(
    private readonly deps: RecorderDeps,
    readonly base: RecorderBase,
  ) {}

  /** True if any record or body was lost. */
  get incomplete(): boolean {
    return this._incomplete;
  }

  get dropped(): number {
    return this._dropped;
  }

  /** A new span for a hop, as a child of `parent`'s span. */
  child(parent: { traceId: string; spanId: string | null }): { span: TraceContext; parentSpanId: string | null } {
    return { span: { traceId: parent.traceId, spanId: newSpanId(this.deps.ids) }, parentSpanId: parent.spanId };
  }

  /**
   * Store a full body and return its reference. The pointer follows ABCA's
   * per-user prefix rule (traces/<user_id>/...), so the existing owner check
   * on downloads (get-trace-url.ts) still applies.
   */
  async body(span: TraceContext, kind: string, text: string): Promise<BodyRef> {
    const ref = { sha256: sha256Hex(text), bytes: Buffer.byteLength(text, 'utf8') };
    const pointer = `s3://traces/${this.base.user_id}/${this.base.task_id}/${span.spanId}/${kind}`;
    try {
      await this.deps.bodies.put(pointer, text);
      return { ...ref, pointer };
    } catch (err) {
      this.markLost('body', err);
      return { ...ref, pointer: null };
    }
  }

  /** Builds the record and tries to store it. Returns the record either way, so callers never depend on the store. */
  async record(hop: Hop, span: TraceContext, parentSpanId: string | null, fields: RecordFields = {}): Promise<HopRecord> {
    const record: HopRecord = {
      trace_id: span.traceId,
      span_id: span.spanId,
      parent_span_id: parentSpanId,
      task_id: this.base.task_id,
      user_id: this.base.user_id,
      repo: this.base.repo,
      hop,
      at: this.deps.clock.now().toISOString(),
      ...fields,
      ...(this.base.replay_of !== undefined && { replay_of: this.base.replay_of }),
    };
    if (this.breakerOpen) {
      this._dropped += 1;
      this._incomplete = true;
      return record;
    }
    try {
      await this.deps.events.append(record);
      this.consecutiveFailures = 0;
    } catch (err) {
      this._dropped += 1;
      this.consecutiveFailures += 1;
      this.markLost(`record:${hop}`, err);
      if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        this.breakerOpen = true;
        this.deps.logger.warn('event writer disabled for the rest of the task', {
          task_id: this.base.task_id,
          consecutive_failures: this.consecutiveFailures,
        });
      }
    }
    return record;
  }

  private markLost(what: string, err: unknown): void {
    if (!this._incomplete) {
      this.deps.logger.warn('telemetry write failed; the run record will be incomplete', {
        task_id: this.base.task_id,
        what,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this._incomplete = true;
  }
}
