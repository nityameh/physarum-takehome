import { findRuns, resolveLocalDate, zonedTimeToUtc } from '../src/find-run';
import { InMemoryTaskStore } from '../src/fakes';
import type { TaskRecord } from '../src/types';

const NOW = new Date('2026-12-09T06:00:00.000Z'); // 11:30 am IST, the morning after

function task(id: string, user: string, created: string, finished?: string): TaskRecord {
  return { task_id: id, user_id: user, repo: 'acme/payments-api', description: '', created_at: created, trace_id: id, status: 'COMPLETED', ...(finished && { finished_at: finished }) };
}

async function store(...tasks: TaskRecord[]): Promise<InMemoryTaskStore> {
  const s = new InMemoryTaskStore();
  for (const t of tasks) await s.put(t);
  return s;
}

describe('finding the run from "3:10 pm yesterday"', () => {
  test('3:10 pm IST yesterday is 09:40 UTC, and finds the run stored in UTC', async () => {
    const s = await store(task('t-right', 'priya', '2026-12-08T09:38:00.000Z', '2026-12-08T09:41:30.000Z'));
    const found = await findRuns(s, { user_id: 'priya', day: 'yesterday', time: '15:10', timeZone: 'Asia/Kolkata' }, NOW);

    expect(found.target_utc).toBe('2026-12-08T09:40:00.000Z');
    expect(found.matches.map((t) => t.task_id)).toEqual(['t-right']);
  });

  test('reading "3:10 pm" as UTC misses that run entirely', async () => {
    const s = await store(task('t-right', 'priya', '2026-12-08T09:38:00.000Z', '2026-12-08T09:41:30.000Z'));
    const found = await findRuns(s, { user_id: 'priya', day: 'yesterday', time: '15:10', timeZone: 'UTC' }, NOW);
    expect(found.matches).toEqual([]);
  });

  test('a long run that started before the window but was still running in it is found, closest first', async () => {
    const s = await store(
      task('t-long', 'priya', '2026-12-08T09:00:00.000Z', '2026-12-08T09:45:00.000Z'), // running at 09:40
      task('t-near', 'priya', '2026-12-08T09:47:00.000Z', '2026-12-08T09:49:00.000Z'), // 7 min after
      task('t-far', 'priya', '2026-12-08T11:00:00.000Z', '2026-12-08T11:05:00.000Z'),
    );
    const found = await findRuns(s, { user_id: 'priya', day: 'yesterday', time: '15:10', timeZone: 'Asia/Kolkata' }, NOW);
    expect(found.matches.map((t) => t.task_id)).toEqual(['t-long', 't-near']);
  });

  test("another user's run at the same time is never returned", async () => {
    const s = await store(task('t-other', 'mallory', '2026-12-08T09:39:00.000Z', '2026-12-08T09:41:00.000Z'));
    const found = await findRuns(s, { user_id: 'priya', day: 'yesterday', time: '15:10', timeZone: 'Asia/Kolkata' }, NOW);
    expect(found.matches).toEqual([]);
  });

  test('"yesterday" is the user\'s yesterday: at 01:30 IST it is still the previous UTC day', () => {
    const lateEvening = new Date('2026-12-08T20:00:00.000Z'); // 01:30 on 9 Dec in India
    expect(resolveLocalDate('yesterday', lateEvening, 'Asia/Kolkata')).toBe('2026-12-08');
    expect(resolveLocalDate('yesterday', lateEvening, 'UTC')).toBe('2026-12-07');
  });

  test('daylight saving: 03:30 New York on the day clocks go forward uses the new offset', () => {
    expect(zonedTimeToUtc('2026-03-08', '03:30', 'America/New_York').toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(zonedTimeToUtc('2026-01-15', '03:30', 'America/New_York').toISOString()).toBe('2026-01-15T08:30:00.000Z');
  });
});
