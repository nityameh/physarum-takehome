/**
 * The workflows are part of the gate, so they get tests too. These check the
 * properties the design depends on; a change that breaks one fails here
 * before it can weaken the gate.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

const repoRoot = join(__dirname, '..', '..');
const load = (path: string) => parse(readFileSync(join(repoRoot, path), 'utf8'));

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
const stepsOf = (wf: { jobs: Record<string, { steps: Step[] }> }) => Object.values(wf.jobs).flatMap((j) => j.steps);

describe('guardrails.yml (guardrail gate)', () => {
  const wf = load('.github/workflows/guardrails.yml');

  test('runs on pull_request_target only, so the base branch judges the PR', () => {
    expect(Object.keys(wf.on)).toEqual(['pull_request_target']);
  });

  test('re-runs when a label is added or removed, and on every push', () => {
    expect(wf.on.pull_request_target.types).toEqual(expect.arrayContaining(['synchronize', 'labeled', 'unlabeled']));
  });

  test('never checks out the PR head (that would run untrusted code with a write token)', () => {
    for (const step of stepsOf(wf).filter((s) => s.uses?.startsWith('actions/checkout'))) {
      expect(step.with?.ref).toBeUndefined();
      expect(step.with?.['persist-credentials']).toBe(false);
    }
  });

  test('has no job-level `if:` that could turn a run into a "skipped" (= passing) check', () => {
    for (const job of Object.values(wf.jobs) as { if?: string }[]) expect(job.if).toBeUndefined();
  });

  test('starts with no permissions and grants only what the job needs', () => {
    expect(wf.permissions).toEqual({});
    expect(wf.jobs['protected-paths'].permissions).toEqual({ contents: 'read', issues: 'read', 'pull-requests': 'write' });
  });
});

describe('test-ratchet.yml (test ratchet)', () => {
  const wf = load('.github/workflows/test-ratchet.yml');

  test('runs on pull_request (read-only token: it runs the PR code) and re-runs on label changes', () => {
    expect(Object.keys(wf.on)).toEqual(['pull_request']);
    expect(wf.on.pull_request.types).toEqual(expect.arrayContaining(['synchronize', 'labeled', 'unlabeled']));
    expect(Object.values(wf.jobs.ratchet.permissions)).not.toContain('write');
  });

  test('compares against the base commit the PR targets', () => {
    const refs = stepsOf(wf).filter((s) => s.uses?.startsWith('actions/checkout')).map((s) => s.with?.ref);
    expect(refs).toContain('${{ github.event.pull_request.base.sha }}');
  });
});

describe('templates/agentic-platform-ci.yml (PR pipeline template)', () => {
  const wf = load('d2-quality-gates/templates/agentic-platform-ci.yml');
  const runs = (job: string) => wf.jobs[job].steps.map((s: Step) => s.run ?? '').join('\n');

  test('runs on every pull request and in the merge queue', () => {
    expect(Object.keys(wf.on).sort()).toEqual(['merge_group', 'pull_request']);
  });

  test('the "trusted" job runs lint, unit tests and a secret scan of the change', () => {
    expect(runs('trusted')).toMatch(/ruff check src\//);
    expect(runs('trusted')).toMatch(/pytest tests\/unit/);
    expect(runs('trusted')).toMatch(/gitleaks[\s\S]*detect[\s\S]*--log-opts "\$BASE_SHA\.\.HEAD"/);
    expect(wf.jobs.trusted.if).toBeUndefined();
  });

  test('the "merge-only" job runs only in the merge queue and scans Terraform with checkov', () => {
    expect(wf.jobs['merge-only'].if).toBe("github.event_name == 'merge_group'");
    expect(runs('merge-only')).toMatch(/checkov -d infrastructure/);
  });

  test('no job can write to the repository', () => {
    expect(wf.permissions).toEqual({});
    for (const job of Object.values(wf.jobs) as { permissions: Record<string, string> }[]) {
      expect(job.permissions).toEqual({ contents: 'read' });
    }
  });
});
