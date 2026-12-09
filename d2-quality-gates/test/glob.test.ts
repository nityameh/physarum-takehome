import { firstMatch, globToRegExp } from '../src/glob';

describe('globToRegExp', () => {
  test.each([
    ['.github/**', '.github/workflows/ci.yml', true],
    ['.github/**', '.github', true],
    ['.github/**', '.githubx/file', false],
    ['.github/**', 'src/.github/x', false],
    ['AGENTS.md', 'AGENTS.md', true],
    ['AGENTS.md', 'cdk/AGENTS.md', false],
    ['**/AGENTS.md', 'AGENTS.md', true],
    ['**/AGENTS.md', 'cdk/src/AGENTS.md', true],
    ['**/AGENTS.md', 'cdk/NOT_AGENTS.md', false],
    ['*.toml', 'osv-scanner.toml', true],
    ['*.toml', 'cdk/osv-scanner.toml', false],
    ['src/?.ts', 'src/a.ts', true],
    ['src/?.ts', 'src/ab.ts', false],
    ['.gitleaks.toml', '.gitleaksXtoml', false], // the dot is literal, not "any character"
  ])('%s vs %s → %s', (pattern, path, expected) => {
    expect(globToRegExp(pattern).test(path)).toBe(expected);
  });
});

describe('firstMatch', () => {
  test('normalises Windows separators and a leading ./', () => {
    expect(firstMatch('.\\.github\\workflows\\ci.yml', ['.github/**'])).toBe('.github/**');
  });
  test('returns undefined when nothing matches', () => {
    expect(firstMatch('src/app.ts', ['.github/**', '**/AGENTS.md'])).toBeUndefined();
  });
});
