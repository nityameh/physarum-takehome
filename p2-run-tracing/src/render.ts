/**
 * How the prompt is built from its parts.
 *
 * The live run and the replay both call this function. That is what lets a
 * replay prove the record is complete: rebuild the prompt from the recorded
 * parts and check it hashes to the recorded prompt hash (replay level 2).
 *
 * ABCA: the user prompt is assembled during context hydration
 * (cdk/src/handlers/shared/context-hydration.ts); the system prompt is built
 * in the agent (agent/src/prompt_builder.py).
 */

export interface MemoryPart {
  readonly record_id: string;
  readonly text: string;
}

export function renderUserPrompt(description: string, memory: readonly MemoryPart[]): string {
  const lines = [`## Task`, description.trim()];
  if (memory.length > 0) {
    lines.push('', '## What we know about this repository');
    for (const m of memory) lines.push(`- ${m.text.trim()}`);
  }
  return lines.join('\n');
}

/** Rough token estimate (ABCA's hydration reports a token_estimate too). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
