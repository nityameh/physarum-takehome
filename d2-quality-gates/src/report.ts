import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GateResult, GatesConfig } from './types';

/** Loads gates.config.json from the workspace root (one folder above src/ and src/cli/). */
export function loadConfig(path = join(__dirname, '..', 'gates.config.json')): GatesConfig {
  return JSON.parse(readFileSync(path, 'utf8')) as GatesConfig;
}

/** Prints the result, adds it to the job summary, and returns the process exit code. */
export function publish(title: string, result: GateResult): number {
  const icon = result.status === 'pass' ? 'PASS' : 'BLOCKED';
  const text = [`${title}: ${icon}`, result.summary, ...result.details.map((d) => `  ${d}`)].join('\n');
  console.log(text);
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) {
    const md = [`### ${title}: ${icon}`, '', result.summary, '', ...result.details.map((d) => `- ${d.trim()}`), ''].join('\n');
    appendFileSync(summaryFile, md);
  }
  return result.status === 'pass' ? 0 : 1;
}
