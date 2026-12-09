/**
 * A small path matcher for the protected-path list.
 *
 * Supported syntax (enough for CODEOWNERS-style lists, nothing more):
 *   `**`   any number of path segments, including none
 *   `*`    any characters except `/`
 *   `?`    one character except `/`
 * A pattern is anchored at the repository root: `AGENTS.md` matches only the
 * root file; write `**\/AGENTS.md` to match it in every folder.
 *
 * Written here instead of pulling in a glob library: the gate is itself a
 * guardrail, so it keeps its dependency surface small.
 */

export function globToRegExp(pattern: string): RegExp {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      const atStart = i === 0 || pattern[i - 1] === '/';
      const slashAfter = pattern[i + 2] === '/';
      if (atStart && slashAfter) {
        out += '(?:.*/)?'; // `**/` → zero or more leading folders
        i += 3;
        continue;
      }
      if (atStart && i + 2 === pattern.length && i > 0) {
        // `dir/**` → everything under dir. The `/` before `**` was already
        // emitted; make it part of the optional tail so `dir` itself matches too.
        out = out.slice(0, -1) + '(?:/.*)?';
        i += 2;
        continue;
      }
      out += '.*';
      i += 2;
      continue;
    }
    if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  return new RegExp(`^${out}$`);
}

/** Returns the first pattern that matches `path`, or undefined. */
export function firstMatch(path: string, patterns: readonly string[]): string | undefined {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '');
  return patterns.find((p) => globToRegExp(p).test(normalized));
}
