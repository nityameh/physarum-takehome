/**
 * npm run demo
 *
 * "The agent gave a wrong answer at 3:10 pm yesterday." Walks that complaint
 * from the run, to finding it, to the cause, to proving the cause by replay.
 *
 *   1. 8 Dec, 3:10 pm IST: a task adds a health endpoint. The code says the API
 *      base path is /v2, but a memory record written months ago by another task
 *      says /v1. The agent trusts memory and ships /v1/health.
 *   2. 9 Dec: the user complains. Find the run from their time and zone.
 *   3. Read the timeline (level 1): one trace, every hop, and the memory record
 *      with the task that wrote it.
 *   4. Re-render (level 2): the record rebuilds the exact prompt.
 *   5. Re-run with recorded tools (level 3): the wrong answer reproduces 5 of 5.
 *   6. Counterfactual (level 4): the same run without that one memory record
 *      gives the right answer 5 of 5.
 *   7. Nothing real was written: same PR count, memory writes, notifications.
 */

import {
  CapturingLogger, FakeFanOut, FakeGitHub, FakeRepoTools, InMemoryBodyStore, InMemoryEventStore,
  InMemoryMemoryStore, InMemoryTaskStore, ManualClock, ScriptedCodingModel, SeqIds,
} from '../src/fakes';
import { findRuns } from '../src/find-run';
import { runTask } from '../src/pipeline';
import type { PipelineDeps } from '../src/pipeline';
import { loadRecording, replay, rerender, timeline } from '../src/replay';

const USER = 'user-priya';
const REPO = 'acme/payments-api';

function step(n: number, title: string): void {
  console.log(`\n━━ ${n}. ${title} ${'━'.repeat(Math.max(0, 70 - title.length))}`);
}

async function main(): Promise<void> {
  const clock = ManualClock.at('2026-12-08T09:40:00.000Z'); // 3:10 pm IST
  clock.tickMs = 700;
  const events = new InMemoryEventStore();
  const bodies = new InMemoryBodyStore();
  const tasks = new InMemoryTaskStore();
  const memory = new InMemoryMemoryStore(clock);
  const ids = new SeqIds();
  const logger = new CapturingLogger();
  const github = new FakeGitHub();
  const fanout = new FakeFanOut();
  const model = new ScriptedCodingModel();
  const staleId = memory.seed(`repo:${REPO}`, "The service's API base path is /v1.", 'task-0412', '2026-06-01T08:00:00.000Z');

  const deps: PipelineDeps = {
    events, bodies, tasks, clock, ids, logger, memory, model, github, fanout,
    tools: new FakeRepoTools(new Map([['src/config.ts', "export const API_BASE = '/v2';"]])),
    config: {
      modelId: 'global.anthropic.claude-opus-5-5',
      systemPrompt: 'You are a background coding agent. Read the code before you change it. Open a pull request when done.',
      promptLabel: 'system_prompt_v1',
      toolSchemas: [{ name: 'read_file', description: 'Read a file', input_schema: { type: 'object' } }],
      maxTurns: 6,
      build: { agent_image_digest: 'sha256:7f3a9c2e1b4d5f60718293a4b5c6d7e8f9012345', git_sha: '681770d5' },
    },
  };

  step(1, 'The run: 8 Dec, 3:10 pm IST');
  const run = await runTask(deps, { user_id: USER, repo: REPO, description: 'Add a health-check endpoint under the API base path.' });
  console.log(`task ${run.task_id} → "${run.answer}"   PR: ${run.pr_url}`);
  console.log(`the code says: export const API_BASE = '/v2';   → the answer is wrong`);

  step(2, 'The complaint, next morning: find the run');
  clock.tickMs = 0;
  clock.set('2026-12-09T06:00:00.000Z');
  const found = await findRuns(tasks, { user_id: USER, day: 'yesterday', time: '15:10', timeZone: 'Asia/Kolkata' }, clock.now());
  console.log(`"3:10 pm yesterday" in Asia/Kolkata = ${found.target_utc}; window ${found.from_utc} → ${found.to_utc}`);
  console.table(found.matches.map((t) => ({ task: t.task_id, created_at: t.created_at, trace_id: t.trace_id, prompt_version: t.prompt_version, model: t.model_id, image: t.agent_image_digest?.slice(0, 19) })));

  const rec = await loadRecording(events, found.matches[0]!.task_id);

  step(3, 'Level 1, re-read: one trace, every hop');
  console.log(`trace ${rec.trace_id}: ${new Set(rec.records.map((r) => r.trace_id)).size} trace id across ${rec.records.length} records`);
  console.table(timeline(rec));

  step(4, 'Level 2, re-render: does the record rebuild the exact prompt?');
  const rr = await rerender(rec, bodies);
  console.log(`user prompt hash   recorded ${rr.user_prompt.expected.slice(0, 12)}   rebuilt ${rr.user_prompt.actual.slice(0, 12)}`);
  console.log(`system prompt ver  recorded ${rr.system_prompt_version.expected}   rebuilt ${rr.system_prompt_version.actual}`);
  console.log(rr.ok ? '→ complete: safe to re-run' : '→ INCOMPLETE: do not re-run');

  const before = { prs: github.prs.length, memoryWrites: memory.writes, notifications: fanout.sent.length };
  const replayDeps = { events, bodies, clock: ManualClock.at(rec.records[0]!.at), ids, logger, model };
  const owner = { user_id: USER, role: 'user' as const };

  step(5, 'Level 3, re-run 5 times with recorded tool outputs');
  const same = await replay(replayDeps, rec, { caller: owner, runs: 5 });
  console.log(`wrong answer reproduced ${same.reproduced}/${same.runs}   (cost cap per run $${same.cost_cap_usd.toFixed(4)})`);
  console.log(`→ ${same.reproduced === same.runs ? 'not sampling noise: the cause is in the input or the prompt' : 'partly sampling noise'}`);

  step(6, `Level 4, counterfactual: same run without memory record ${staleId}`);
  const without = await replay(replayDeps, rec, { caller: owner, runs: 5, change: { dropMemoryRecordIds: [staleId] } });
  console.log(`wrong answer reproduced ${without.reproduced}/${without.runs}; answers: ${[...new Set(without.answers)].join(' | ')}`);
  console.log(`→ cause: stale memory record ${staleId}, written by task-0412 on 2026-06-01. Fix: expire or correct it, and make the agent prefer code over memory.`);

  step(7, 'Nothing real was written by the replays');
  const after = { prs: github.prs.length, memoryWrites: memory.writes, notifications: fanout.sent.length };
  console.table({ before, after });
  console.log(`replay records written: ${events.byReplayOf(rec.task_id).length}, all tagged replay_of=${rec.task_id}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
