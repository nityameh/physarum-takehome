/**
 * Versions as hashes of content, not names.
 *
 * ABCA today: `computePromptVersion(template, overrides)` documents `template`
 * as "the base system prompt template text" (cdk/src/handlers/shared/prompt-version.ts:34-44),
 * but its only caller passes the label 'system_prompt_v1'
 * (cdk/src/handlers/shared/orchestrator.ts:650-651). Editing the prompt text
 * without renaming the label leaves the version unchanged, so two runs with
 * different prompts look identical in `bgagent replay`.
 *
 * `labelPromptVersion` reproduces today's behaviour so a test can show the
 * problem. `contentPromptVersion` is the fix: hash the rendered text, in the
 * agent, where the text actually exists.
 */

import { createHash } from 'node:crypto';
import type { ToolSchema } from './types';

/** Same length ABCA uses (PROMPT_VERSION_HASH_HEX_LENGTH). */
const VERSION_HEX_LENGTH = 12;

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** JSON with object keys sorted at every level, so equal content always hashes equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** ABCA's computePromptVersion, called the way orchestrator.ts:651 calls it. */
export function labelPromptVersion(template: string, overrides?: Record<string, string>): string {
  let input = template;
  if (overrides && Object.keys(overrides).length > 0) {
    const sorted: Record<string, string> = {};
    for (const k of Object.keys(overrides).sort()) sorted[k] = overrides[k]!;
    input += JSON.stringify(sorted);
  }
  return sha256Hex(input).slice(0, VERSION_HEX_LENGTH);
}

/** The fix: a hash of the system prompt exactly as it was sent to the model. */
export function contentPromptVersion(renderedSystemPrompt: string): string {
  return sha256Hex(renderedSystemPrompt).slice(0, VERSION_HEX_LENGTH);
}

/** A hash of the tool list the model was offered, independent of list or key order. */
export function toolSchemaVersion(tools: readonly ToolSchema[]): string {
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  return sha256Hex(canonicalJson(sorted)).slice(0, VERSION_HEX_LENGTH);
}
