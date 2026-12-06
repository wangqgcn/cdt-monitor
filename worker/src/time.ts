/** Wall-clock helpers for an IANA time zone, built on Intl (Workers have no zoneinfo). */
import { UserError } from './errors.ts';

export const HHMM_RE = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
const MINUTE = 60_000;
const DAY = 86_400_000;

export interface Wall {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock fields of the instant ms (epoch milliseconds) in tz. */
export function wall(ms: number, tz: string): Wall {
  const parts: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return {
    year: parts.year!, month: parts.month!, day: parts.day!,
    hour: parts.hour! % 24, minute: parts.minute!, second: parts.second!,
  };
}

function wallAsUtc(w: Wall): number {
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
}

/** Epoch ms of a wall-clock time in tz (the earlier instant when the time is ambiguous). */
export function fromWall(w: Wall, tz: string): number {
  const target = wallAsUtc(w);
  // offset = wall - utc; refine twice so DST transitions settle.
  let guess = target;
  for (let i = 0; i < 2; i++) {
    const offset = wallAsUtc(wall(guess, tz)) - guess;
    guess = target - offset;
  }
  return guess;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

export function formatDate(ms: number, tz: string): string {
  const w = wall(ms, tz);
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}

export function formatMonth(ms: number, tz: string): string {
  const w = wall(ms, tz);
  return `${w.year}-${pad(w.month)}`;
}

export function formatDateTime(ms: number, tz: string): string {
  const w = wall(ms, tz);
  return `${formatDate(ms, tz)} ${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}`;
}

/** MM-DD HH:MM, for timer listings. */
export function formatShort(ms: number, tz: string): string {
  const w = wall(ms, tz);
  return `${pad(w.month)}-${pad(w.day)} ${pad(w.hour)}:${pad(w.minute)}`;
}

function parseHHMM(at: string): [number, number] {
  if (typeof at !== 'string' || !HHMM_RE.test(at)) {
    throw new UserError('时间格式应为 HH:MM，例如 08:00 或 23:30');
  }
  const [h, m] = at.split(':').map(Number);
  return [h!, m!];
}

/** HH:MM on the calendar day of `ms` in tz, shifted by `days`. */
function atOnDay(ms: number, tz: string, hour: number, minute: number, days: number): number {
  const w = wall(ms, tz);
  const date = new Date(Date.UTC(w.year, w.month - 1, w.day) + days * DAY);
  return fromWall({
    year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
    hour, minute, second: 0,
  }, tz);
}

/** Epoch ms of the next HH:MM in tz strictly after now. */
export function nextDue(at: string, tz: string, now: number): number {
  const [hour, minute] = parseHHMM(at);
  const today = atOnDay(now, tz, hour, minute, 0);
  return today > now ? today : atOnDay(now, tz, hour, minute, 1);
}

export const REPORT_WINDOW_MS = 11 * MINUTE; // report_time .. report_time + 10 min

/** Date (YYYY-MM-DD) of the report window containing now, or null outside any window. */
export function reportWindowDay(reportTime: string, now: number, tz: string): string | null {
  const [hour, minute] = parseHHMM(reportTime);
  for (const days of [0, -1]) {
    const start = atOnDay(now, tz, hour, minute, days);
    if (start <= now && now < start + REPORT_WINDOW_MS) return formatDate(start, tz);
  }
  return null;
}
