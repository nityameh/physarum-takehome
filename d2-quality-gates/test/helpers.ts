import { loadConfig } from '../src/report';
import type { GatesConfig, LabelEvent, PullRequestFacts } from '../src/types';

/** The real config file, so the tests also check the list that ships. */
export const config: GatesConfig = loadConfig();

export const AGENT_BRANCH = 'bgagent/01JTASK/add-endpoint';

export function pr(overrides: Partial<PullRequestFacts> = {}): PullRequestFacts {
  return {
    number: 7,
    author: 'abca-agent[bot]',
    headRef: AGENT_BRANCH,
    headSha: 'abc123',
    labels: [],
    action: 'opened',
    ...overrides,
  };
}

export function labeled(label: string, actor: string, at = '2026-12-09T10:00:00Z'): LabelEvent {
  return { event: 'labeled', label, actor, createdAt: at };
}

export function unlabeled(label: string, actor: string, at = '2026-12-09T11:00:00Z'): LabelEvent {
  return { event: 'unlabeled', label, actor, createdAt: at };
}
