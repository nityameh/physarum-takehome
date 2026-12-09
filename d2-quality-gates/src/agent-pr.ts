import type { GatesConfig, PullRequestFacts } from './types';

/**
 * Is this pull request from a coding agent?
 *
 * Three signals, any one is enough:
 *   - the head branch starts with an agent prefix (ABCA: `bgagent/`),
 *   - the PR carries an agent label,
 *   - the PR author is a known agent account.
 *
 * A false negative (an agent PR not recognised) only drops the extra rule for
 * agents; CODEOWNERS and the normal checks still apply. A false positive (a
 * human PR treated as an agent's) only asks for one more approval. Both
 * failure modes are safe, so "any signal" is the right combination.
 */
export function agentSignals(pr: PullRequestFacts, cfg: GatesConfig['agent']): string[] {
  const signals: string[] = [];
  const prefix = cfg.branchPrefixes.find((p) => pr.headRef.startsWith(p));
  if (prefix) signals.push(`branch starts with "${prefix}"`);
  const label = cfg.labels.find((l) => pr.labels.includes(l));
  if (label) signals.push(`label "${label}"`);
  if (cfg.authors.includes(pr.author)) signals.push(`author "${pr.author}"`);
  return signals;
}
