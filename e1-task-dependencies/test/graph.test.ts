import { validateGraph } from '../src/graph';

const node = (key: string, dependsOn: string[] = []) => ({ key, dependsOn });

describe('validateGraph', () => {
  test('a chain is valid and its layers follow the dependency order', () => {
    const result = validateGraph([node('add-endpoint', ['add-column']), node('add-column'), node('add-tests', ['add-endpoint'])]);
    expect(result).toEqual({ ok: true, layers: [['add-column'], ['add-endpoint'], ['add-tests']] });
  });

  test('a diamond is valid: both middle tasks share a layer', () => {
    const result = validateGraph([node('a'), node('b', ['a']), node('c', ['a']), node('d', ['b', 'c'])]);
    expect(result).toEqual({ ok: true, layers: [['a'], ['b', 'c'], ['d']] });
  });

  test('two tasks that depend on each other are rejected, and the message names the cycle', () => {
    const result = validateGraph([node('a', ['b']), node('b', ['a'])]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('cycle');
    expect(result.message).toContain('a → b → a');
  });

  test('a longer cycle hidden behind a valid root is still found', () => {
    const result = validateGraph([node('root'), node('x', ['root', 'z']), node('y', ['x']), node('z', ['y'])]);
    expect(result).toMatchObject({ ok: false, reason: 'cycle' });
  });

  test('a task that depends on itself is rejected', () => {
    expect(validateGraph([node('a', ['a'])])).toMatchObject({ ok: false, reason: 'self_dependency' });
  });

  test('a dependency on a task that is not in the plan is rejected', () => {
    expect(validateGraph([node('a', ['ghost'])])).toMatchObject({ ok: false, reason: 'missing_dependency' });
  });

  test('a duplicate key is rejected', () => {
    expect(validateGraph([node('a'), node('a')])).toMatchObject({ ok: false, reason: 'duplicate_key' });
  });
});
