/**
 * Which memory records went into the prompt, and which task wrote them.
 *
 * ABCA today keeps provenance on WRITE and drops it on READ:
 * - agent/src/memory.py:130-138 writes each record with metadata task_id,
 *   content_sha256 and pr_url;
 * - cdk/src/handlers/shared/memory.ts:47-52 returns `MemoryContext` as plain
 *   strings (repo_knowledge: string[], past_episodes: string[]);
 * - hydration_complete (orchestrator.ts:926-934) records only
 *   `has_memory_context: true/false`.
 *
 * So when a stale memory record steers a task, nothing says which record it
 * was or which earlier task wrote it. `loadMemoryContextToday` reproduces that
 * shape; `loadMemoryWithProvenance` is the fix.
 */

import type { MemoryStore } from './ports';
import type { MemoryRecord } from './types';
import { sha256Hex } from './versions';

export const MEMORY_LIMIT = 5;

/** Today's shape: the texts only. */
export async function loadMemoryContextToday(store: MemoryStore, namespace: string, query: string): Promise<string[]> {
  const records = await store.search(namespace, query, MEMORY_LIMIT);
  return records.map((r) => r.text);
}

export interface MemoryUsed {
  readonly record_id: string;
  readonly source_task_id: string;
  readonly content_sha256: string;
  readonly written_at: string;
}

export interface MemoryRejected {
  readonly record_id: string;
  readonly reason: 'hash_mismatch';
}

export interface LoadedMemory {
  /** What goes into the prompt, aligned with `used`. */
  readonly records: readonly { readonly record_id: string; readonly text: string }[];
  readonly used: readonly MemoryUsed[];
  readonly rejected: readonly MemoryRejected[];
}

/**
 * The fix: keep each record's id, source task and hash next to its text.
 *
 * A record whose text no longer matches the hash it was written with is left
 * out of the prompt and reported. ABCA's read path performs a similar check
 * (the comment at memory.py:125-126 describes it); here the outcome is also
 * recorded, so an investigator sees that a record was rejected.
 */
export async function loadMemoryWithProvenance(store: MemoryStore, namespace: string, query: string): Promise<LoadedMemory> {
  const found: MemoryRecord[] = await store.search(namespace, query, MEMORY_LIMIT);
  const records: { record_id: string; text: string }[] = [];
  const used: MemoryUsed[] = [];
  const rejected: MemoryRejected[] = [];
  for (const r of found) {
    if (sha256Hex(r.text) !== r.content_sha256) {
      rejected.push({ record_id: r.record_id, reason: 'hash_mismatch' });
      continue;
    }
    records.push({ record_id: r.record_id, text: r.text });
    used.push({
      record_id: r.record_id,
      source_task_id: r.source_task_id,
      content_sha256: r.content_sha256,
      written_at: r.written_at,
    });
  }
  return { records, used, rejected };
}
