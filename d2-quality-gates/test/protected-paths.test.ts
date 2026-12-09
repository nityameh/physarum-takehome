import { checkProtectedPaths, touchedProtectedPaths } from '../src/protected-paths';
import type { ChangedFile } from '../src/types';
import { config, labeled, pr } from './helpers';

const files = (...paths: string[]): ChangedFile[] => paths.map((path) => ({ path }));
const run = (overrides: Partial<Parameters<typeof checkProtectedPaths>[0]> = {}) =>
  checkProtectedPaths({ pr: pr(), files: files('src/app.ts'), filesTruncated: false, labelEvents: [], config, ...overrides });

describe('which files are protected (the shipped list)', () => {
  test.each([
    '.github/workflows/ci.yml',
    'AGENTS.md',
    'cdk/AGENTS.md',
    'CLAUDE.md',
    '.claude/settings.json',
    '.mcp.json',
    '.semgrep/rules.yml',
    '.gitleaks.toml',
    'agent/osv-scanner.toml',
    '.pre-commit-config.yaml',
    'd2-quality-gates/src/protected-paths.ts',
    'd2-quality-gates/gates.config.json',
  ])('%s is protected', (path) => {
    expect(touchedProtectedPaths(files(path), config.protectedPaths)).toHaveLength(1);
  });

  test.each(['src/app.ts', 'docs/AGENTS-guide.md', 'd2-quality-gates/test/glob.test.ts', 'e1-task-dependencies/src/graph.ts'])('%s is not protected', (path) => {
    expect(touchedProtectedPaths(files(path), config.protectedPaths)).toEqual([]);
  });

  test('the gate protects its own code and config, and the workflows that run it', () => {
    // Without this, an agent could weaken the gate in the same PR that needs it.
    for (const path of ['d2-quality-gates/src/approval.ts', 'd2-quality-gates/gates.config.json', '.github/workflows/guardrails.yml', '.github/workflows/test-ratchet.yml']) {
      expect(touchedProtectedPaths(files(path), config.protectedPaths)).not.toEqual([]);
    }
  });

  test('moving a protected file away counts as changing it', () => {
    const renamed: ChangedFile[] = [{ path: 'docs/old-agents.md', previousPath: 'AGENTS.md' }];
    expect(touchedProtectedPaths(renamed, config.protectedPaths)).toEqual(['AGENTS.md (matches AGENTS.md)']);
  });
});

describe('checkProtectedPaths', () => {
  test('a human PR passes even when it edits a workflow (CODEOWNERS covers humans)', () => {
    const result = run({ pr: pr({ author: 'nityameh', headRef: 'feat/ci' }), files: files('.github/workflows/ci.yml') });
    expect(result.status).toBe('pass');
  });

  test('an agent PR that touches only ordinary code passes', () => {
    expect(run().status).toBe('pass');
  });

  test('an agent PR that edits AGENTS.md is blocked, and the message says which file and how to clear it', () => {
    const result = run({ files: files('src/app.ts', 'AGENTS.md') });
    expect(result.status).toBe('blocked');
    expect(result.details).toContain('AGENTS.md (matches AGENTS.md)');
    expect(result.details.join('\n')).toContain('"guardrails-approved"');
  });

  test('an agent PR that edits a workflow passes once an approver adds the label', () => {
    const result = run({
      pr: pr({ labels: ['guardrails-approved'], action: 'labeled' }),
      files: files('.github/workflows/ci.yml'),
      labelEvents: [labeled('guardrails-approved', 'nityameh')],
    });
    expect(result).toMatchObject({ status: 'pass', summary: expect.stringContaining('approved by nityameh') });
  });

  test('the same approval does not cover new commits pushed after it', () => {
    const result = run({
      pr: pr({ labels: ['guardrails-approved'], action: 'synchronize' }),
      files: files('.github/workflows/ci.yml'),
      labelEvents: [labeled('guardrails-approved', 'nityameh')],
    });
    expect(result.status).toBe('blocked');
  });

  test('the agent adding the label itself does not count', () => {
    const result = run({
      pr: pr({ labels: ['guardrails-approved'] }),
      files: files('CLAUDE.md'),
      labelEvents: [labeled('guardrails-approved', 'abca-agent[bot]')],
    });
    expect(result.status).toBe('blocked');
  });

  test('fails closed when GitHub could not list every file', () => {
    const result = run({ files: files('src/a.ts'), filesTruncated: true });
    expect(result.status).toBe('blocked');
    expect(result.details[0]).toContain('truncated');
  });
});
