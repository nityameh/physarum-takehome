/**
 * The thin adapter between GitHub and the gates. Everything here is I/O; the
 * decisions live in protected-paths.ts, approval.ts and test-ratchet.ts and
 * are tested without a network.
 */

import { readFileSync } from 'node:fs';
import type { ChangedFile, LabelEvent, PullRequestFacts } from './types';

const API = process.env.GITHUB_API_URL ?? 'https://api.github.com';
/** GitHub's "list pull request files" endpoint returns at most 3000 files. */
const MAX_FILES = 3000;

export class GitHubClient {
  constructor(
    private readonly token: string,
    private readonly repo: string,
  ) {}

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(`${API}/repos/${this.repo}${path}`, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...init.headers,
      },
    });
    return res;
  }

  private async getAllPages<T>(path: string, limit = Infinity): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; items.length < limit; page += 1) {
      const res = await this.request(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!res.ok) throw new Error(`GET ${path} failed: ${res.status} ${await res.text()}`);
      const batch = (await res.json()) as T[];
      items.push(...batch);
      if (batch.length < 100) break;
    }
    return items;
  }

  async listFiles(pr: number): Promise<{ files: ChangedFile[]; truncated: boolean }> {
    const raw = await this.getAllPages<{ filename: string; previous_filename?: string }>(`/pulls/${pr}/files`, MAX_FILES);
    return {
      files: raw.map((f) => ({ path: f.filename, previousPath: f.previous_filename })),
      truncated: raw.length >= MAX_FILES,
    };
  }

  async listLabelEvents(pr: number): Promise<LabelEvent[]> {
    const raw = await this.getAllPages<{ event: string; label?: { name: string }; actor?: { login: string }; created_at: string }>(
      `/issues/${pr}/events`,
    );
    return raw
      .filter((e) => (e.event === 'labeled' || e.event === 'unlabeled') && e.label && e.actor)
      .map((e) => ({ event: e.event as LabelEvent['event'], label: e.label!.name, actor: e.actor!.login, createdAt: e.created_at }));
  }

  async removeLabel(pr: number, label: string): Promise<void> {
    const res = await this.request(`/issues/${pr}/labels/${encodeURIComponent(label)}`, { method: 'DELETE' });
    // 404 = already gone; fine.
    if (!res.ok && res.status !== 404) throw new Error(`removing label "${label}" failed: ${res.status}`);
  }
}

/** Reads the pull request facts from the webhook payload GitHub Actions writes to disk. */
export function readPullRequestEvent(eventPath: string): PullRequestFacts {
  const payload = JSON.parse(readFileSync(eventPath, 'utf8')) as {
    action?: string;
    pull_request?: {
      number: number;
      user: { login: string };
      head: { ref: string; sha: string };
      labels: { name: string }[];
    };
  };
  const pr = payload.pull_request;
  if (!pr) throw new Error('this gate runs only on pull_request or pull_request_target events');
  return {
    number: pr.number,
    author: pr.user.login,
    headRef: pr.head.ref,
    headSha: pr.head.sha,
    labels: pr.labels.map((l) => l.name),
    action: payload.action ?? '',
  };
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}
