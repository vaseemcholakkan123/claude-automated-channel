// Timezone-aware slot maths using only Intl (DST-safe, no dependencies).
import { DAYS, type Day } from './types.ts';

interface Parts { y: number; m: number; d: number; hh: number; mm: number; ss: number; weekday: Day }

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' });
    fmtCache.set(tz, f);
  }
  return f;
}

export function zonedParts(d: Date, tz: string): Parts {
  const p: Record<string, string> = {};
  for (const x of fmt(tz).formatToParts(d)) p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day, hh: +p.hour, mm: +p.minute, ss: +p.second, weekday: p.weekday.toLowerCase().slice(0, 3) as Day };
}

/** Offset of tz from UTC at instant t, in ms. */
function offsetAt(t: number, tz: string): number {
  const p = zonedParts(new Date(t), tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - Math.floor(t / 1000) * 1000;
}

/** Local wall-clock time in tz -> UTC instant. Non-existent times (DST gap) move forward. */
export function localToUtc(dateStr: string, time: string, tz: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let t = guess - offsetAt(guess, tz);
  const t2 = guess - offsetAt(t, tz);
  if (t2 !== t) t = Math.max(t, t2);
  return new Date(t);
}

export function localDateStr(d: Date, tz: string): string {
  const p = zonedParts(d, tz);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

function addDays(dateStr: string, n: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function weekdayOf(dateStr: string): Day {
  const [y, m, d] = dateStr.split('-').map(Number);
  return DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

export interface SlotInstance { key: string; at: Date; localDate: string; time: string }

/** All occurrences of (days x times) in tz whose instant lies in [from, to]. Keys are stable local labels. */
export function slotsBetween(prefix: string, days: Day[], times: string[], tz: string, from: Date, to: Date): SlotInstance[] {
  const out: SlotInstance[] = [];
  const start = addDays(localDateStr(from, tz), -1);
  const end = addDays(localDateStr(to, tz), 1);
  for (let ds = start; ds <= end; ds = addDays(ds, 1)) {
    if (!days.includes(weekdayOf(ds))) continue;
    for (const time of times) {
      const at = localToUtc(ds, time, tz);
      if (at >= from && at <= to) out.push({ key: `${prefix}:${ds}T${time}`, at, localDate: ds, time });
    }
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** Parse a user-supplied publish time: ISO with offset/Z, or "YYYY-MM-DD HH:MM" in the channel timezone. */
export function parsePublishTime(s: string, tz: string): Date {
  const local = s.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/);
  if (local) return localToUtc(local[1], local[2], tz);
  const t = Date.parse(s);
  if (Number.isNaN(t) || !/(Z|[+-]\d{2}:?\d{2})$/.test(s.trim())) throw new Error(`cannot parse time "${s}": use "YYYY-MM-DD HH:MM" (channel timezone) or ISO with Z/offset`);
  return new Date(t);
}
