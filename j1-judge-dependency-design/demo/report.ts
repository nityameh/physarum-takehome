/**
 * Runs the three tests' scenarios against the AI's design and E1, and prints
 * what each one actually did, as a markdown table.
 *
 *   npm run report -w j1-judge-dependency-design
 */

import type { SchedulerUnderTest } from '../src/harness';
import { e1Scheduler, naiveScheduler } from '../src/harness';
import { badPlan, completedButNotFinished, concurrentScans, predecessorFails, startingPointOfB } from '../src/scenarios';

interface Row {
  readonly id: string;
  readonly test: string;
  readonly expected: string;
  readonly observe: (s: SchedulerUnderTest) => Promise<{ text: string; pass: boolean }>;
}

const rows: Row[] = [
  {
    id: '1', test: 'A done; 20 scans at once', expected: 'B started once',
    observe: async (s) => { const o = await concurrentScans(s, 20); return { text: `B started ${o.bStarts}×`, pass: o.bStarts === 1 }; },
  },
  {
    id: '2a', test: 'A COMPLETED, build red', expected: 'B never starts',
    observe: async (s) => gate(await completedButNotFinished(s, { status: 'COMPLETED', buildPassed: false })),
  },
  {
    id: '2b', test: 'A COMPLETED, no build result', expected: 'B never starts',
    observe: async (s) => gate(await completedButNotFinished(s, { status: 'COMPLETED' })),
  },
  {
    id: '2c', test: 'A COMPLETED, PR closed unmerged', expected: 'B never starts',
    observe: async (s) => gate(await completedButNotFinished(s, { status: 'COMPLETED', buildPassed: true }, { closePrUnmerged: true })),
  },
  {
    id: '2d', test: 'A green, PR open → where B starts', expected: "A's branch",
    observe: async (s) => {
      const o = await startingPointOfB(s);
      return { text: o.bBase === o.aBranch ? "A's branch" : `\`${o.bBase}\` (no A code)`, pass: o.bBase === o.aBranch };
    },
  },
  {
    id: '3a', test: 'A FAILED; one scan', expected: 'B skipped + reason; plan failed',
    observe: async (s) => {
      const o = await predecessorFails(s, 100);
      const pass = o.bStatus === 'skipped' && !!o.bReason && o.planAfterOneScan === 'failed';
      return { text: pass ? `B skipped; plan ${o.planAfterOneScan}` : `B ${o.bStatus}; plan "${o.planAfterManyScans}" after ${o.manyScans} scans`, pass };
    },
  },
  {
    id: '3b', test: 'A ↔ B cycle', expected: 'rejected at submit',
    observe: async (s) => bad(await badPlan(s, 'cycle')),
  },
  {
    id: '3c', test: 'depends_on typo', expected: 'rejected at submit',
    observe: async (s) => bad(await badPlan(s, 'missing_dependency')),
  },
];

function gate(o: { bStarts: number; bStatus: string }) {
  const pass = o.bStarts === 0 && o.bStatus === 'skipped';
  return { text: pass ? 'B skipped' : o.bStarts > 0 ? `B started (${o.bStatus})` : `B ${o.bStatus}`, pass };
}

function bad(o: { accepted: boolean; planAfterScans?: string }) {
  return { text: o.accepted ? `accepted; "${o.planAfterScans}" forever` : 'rejected', pass: !o.accepted };
}

async function main() {
  console.log('| # | Scenario | Correct behaviour | AI design (naive) | E1 (main) |');
  console.log('|---|---|---|---|---|');
  for (const row of rows) {
    const naive = await row.observe(naiveScheduler());
    const e1 = await row.observe(e1Scheduler('pr_green'));
    const cell = (r: { text: string; pass: boolean }) => `${r.pass ? '✅' : '❌'} ${r.text}`;
    console.log(`| ${row.id} | ${row.test} | ${row.expected} | ${cell(naive)} | ${cell(e1)} |`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
