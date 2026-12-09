/**
 * "3:10 pm yesterday" → the task(s) that were running then.
 *
 * ABCA stores every timestamp in UTC (progress_writer.py `timestamp`, the task's
 * created_at). Users speak in their own time zone. Searching 15:10 UTC for a
 * user in India misses their 15:10 IST run by five and a half hours, so the
 * first step of any investigation is the conversion.
 *
 * A run matches if it was running at any point in the window, not only if it
 * started in it: the user saw the answer when the run finished.
 */

import type { TaskStore } from './ports';
import type { TaskRecord } from './types';

export interface WhenQuery {
  readonly user_id: string;
  /** 'today', 'yesterday', or an explicit local date 'YYYY-MM-DD'. */
  readonly day: 'today' | 'yesterday' | string;
  /** Local wall-clock time 'HH:MM' (24h). */
  readonly time: string;
  /** IANA zone, e.g. 'Asia/Kolkata'. */
  readonly timeZone: string;
  /** People remember times roughly. Default ±10 minutes. */
  readonly windowMinutes?: number;
}

export interface FindResult {
  readonly target_utc: string;
  readonly from_utc: string;
  readonly to_utc: string;
  /** Closest to the target first. */
  readonly matches: readonly TaskRecord[];
}

export async function findRuns(tasks: TaskStore, q: WhenQuery, now: Date): Promise<FindResult> {
  const date = resolveLocalDate(q.day, now, q.timeZone);
  const target = zonedTimeToUtc(date, q.time, q.timeZone);
  const windowMs = (q.windowMinutes ?? 10) * 60_000;
  const from = target.getTime() - windowMs;
  const to = target.getTime() + windowMs;

  const all = await tasks.listByUser(q.user_id);
  const matches = all
    .filter((t) => {
      const start = Date.parse(t.created_at);
      const end = t.finished_at ? Date.parse(t.finished_at) : start;
      return start <= to && end >= from;
    })
    .sort((a, b) => distance(a, target.getTime()) - distance(b, target.getTime()));

  return {
    target_utc: target.toISOString(),
    from_utc: new Date(from).toISOString(),
    to_utc: new Date(to).toISOString(),
    matches,
  };
}

function distance(t: TaskRecord, target: number): number {
  const start = Date.parse(t.created_at);
  const end = t.finished_at ? Date.parse(t.finished_at) : start;
  if (target >= start && target <= end) return 0;
  return Math.min(Math.abs(target - start), Math.abs(target - end));
}

/** The local calendar date for 'today' / 'yesterday' in `timeZone`, or the given date. */
export function resolveLocalDate(day: string, now: Date, timeZone: string): string {
  if (day !== 'today' && day !== 'yesterday') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`bad date: ${day}`);
    return day;
  }
  const p = partsIn(now, timeZone);
  const back = day === 'yesterday' ? 1 : 0;
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day - back));
  return d.toISOString().slice(0, 10);
}

/**
 * Local wall-clock time in a zone → the UTC instant.
 * Two passes, so a time near a daylight-saving change uses the right offset.
 */
export function zonedTimeToUtc(date: string, time: string, timeZone: string): Date {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
  const tm = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!tm) throw new Error(`bad time: ${time}`);
  const asIfUtc = Date.UTC(y, mo - 1, d, Number(tm[1]), Number(tm[2]));
  let guess = asIfUtc - offsetMs(new Date(asIfUtc), timeZone);
  guess = asIfUtc - offsetMs(new Date(guess), timeZone);
  return new Date(guess);
}

/** How far ahead of UTC the zone is at that instant, in ms (IST → +5h30m). */
function offsetMs(at: Date, timeZone: string): number {
  const p = partsIn(at, timeZone);
  const local = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return local - Math.floor(at.getTime() / 1000) * 1000;
}

function partsIn(at: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const get = (type: string): number => Number(fmt.formatToParts(at).find((x) => x.type === type)?.value);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}
