/**
 * Time zone helpers.
 *
 * All history is bucketed by *local* calendar day, so we need a correct
 * "instant of local midnight" rather than assuming 86_400_000 ms offsets.
 * Asia/Shanghai has no DST, but users may set any IANA zone, so compute the
 * offset properly and refine once.
 */

function partsFormatter(tz: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

interface TZParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function partsAt(ts: number, fmt: Intl.DateTimeFormat): TZParts {
  const out: Record<string, number> = {};
  for (const p of fmt.formatToParts(new Date(ts))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out.year ?? 1970,
    month: out.month ?? 1,
    day: out.day ?? 1,
    // Intl can report hour 24 for midnight in some locales/engines.
    hour: (out.hour ?? 0) % 24,
    minute: out.minute ?? 0,
    second: out.second ?? 0,
  };
}

/** Offset of `tz` from UTC at instant `ts`, in milliseconds (east positive). */
function offsetMs(ts: number, fmt: Intl.DateTimeFormat): number {
  const p = partsAt(ts, fmt);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  // Date.UTC works in whole seconds; ts may carry ms.
  return asUtc - (ts - (ts % 1000));
}

export function localDateKey(ts: number, tz: string): string {
  const p = partsAt(ts, partsFormatter(tz));
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Epoch ms of local 00:00 for the day containing `ts`. */
export function localDayStart(ts: number, tz: string): number {
  const fmt = partsFormatter(tz);
  const p = partsAt(ts, fmt);
  const guess = Date.UTC(p.year, p.month - 1, p.day);
  let candidate = guess - offsetMs(guess, fmt);
  // One refinement handles the offset changing between guess and candidate.
  candidate = guess - offsetMs(candidate, fmt);
  return candidate;
}

/** Epoch ms of local 00:00 `n` calendar days after the day containing `ts`. */
export function localDayStartPlus(ts: number, tz: string, n: number): number {
  const start = localDayStart(ts, tz);
  if (n === 0) return start;
  // Anchor to mid-day before stepping so we never land on a DST boundary gap.
  return localDayStart(start + n * 86_400_000 + 12 * 3_600_000, tz);
}

/** Minutes since local midnight. */
export function minuteOfDay(ts: number, tz: string): number {
  const p = partsAt(ts, partsFormatter(tz));
  return p.hour * 60 + p.minute + p.second / 60;
}

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export function weekdayZh(dayStartTs: number, tz: string): string {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' });
  const short = fmt.format(new Date(dayStartTs + 12 * 3_600_000));
  const map: Record<string, string> = {
    Sun: '周日',
    Mon: '周一',
    Tue: '周二',
    Wed: '周三',
    Thu: '周四',
    Fri: '周五',
    Sat: '周六',
  };
  return map[short] ?? '周日';
}

export function dayLabel(dateKey: string): string {
  const [, m, d] = dateKey.split('-');
  return `${Number(m)}/${Number(d)}`;
}
