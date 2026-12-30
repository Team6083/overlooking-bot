const DEFAULT_TZ = 'Asia/Taipei';

function zonedParts(date: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
    let tz = timeZone;
    let dtf: Intl.DateTimeFormat;
    try {
        dtf = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
        });
    } catch {
        tz = DEFAULT_TZ;
        dtf = new Intl.DateTimeFormat('en-US', {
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
    const map: Record<string, number> = {};
    for (const p of dtf.formatToParts(date)) {
        if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    return {
        year: map.year ?? date.getUTCFullYear(),
        month: map.month ?? date.getUTCMonth() + 1,
        day: map.day ?? date.getUTCDate(),
        hour: map.hour === 24 ? 0 : (map.hour ?? date.getUTCHours()),
        minute: map.minute ?? date.getUTCMinutes(),
        second: map.second ?? date.getUTCSeconds(),
    };
}

/** Compute the UTC offset (ms) of `timeZone` at instant `date`. */
function tzOffsetMs(date: Date, timeZone: string): number {
    const p = zonedParts(date, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return asUtc - date.getTime();
}

/** Convert a wall-clock date/time in `timeZone` into a UTC Date. */
function zonedWallTimeToDate(year: number, month: number, day: number, hour: number, minute: number, second: number, timeZone: string): Date {
    const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    const offset = tzOffsetMs(new Date(naiveUtc), timeZone);
    const candidate = new Date(naiveUtc - offset);
    // Re-evaluate offset once to handle DST transitions cleanly.
    const refinedOffset = tzOffsetMs(candidate, timeZone);
    return new Date(naiveUtc - refinedOffset);
}

/** Compute wait duration (ms) and target Unix timestamp (sec) for the next daily sync run. */
export function msUntilNextDailySync(
    hour: number,
    minute: number,
    timeZone: string,
    now: Date = new Date(),
): { waitMs: number; nextTimestampSec: number } {
    const p = zonedParts(now, timeZone);
    let target = zonedWallTimeToDate(p.year, p.month, p.day, hour % 24, minute % 60, 0, timeZone);
    if (target.getTime() <= now.getTime()) {
        const nextDayUtc = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
        target = zonedWallTimeToDate(
            nextDayUtc.getUTCFullYear(),
            nextDayUtc.getUTCMonth() + 1,
            nextDayUtc.getUTCDate(),
            hour % 24,
            minute % 60,
            0,
            timeZone,
        );
    }
    const waitMs = Math.max(1000, target.getTime() - now.getTime());
    return { waitMs, nextTimestampSec: Math.floor(target.getTime() / 1000) };
}

/** Return start of today (00:00) and 6 days earlier (7-day rolling window) in `timeZone`. */
export function dayBoundsInTimeZone(timeZone: string, now: Date = new Date()): { todayStart: Date; sevenDaysAgo: Date } {
    const p = zonedParts(now, timeZone);
    const todayStart = zonedWallTimeToDate(p.year, p.month, p.day, 0, 0, 0, timeZone);
    const sevenDaysAgo = new Date(todayStart.getTime() - 6 * 86_400_000);
    return { todayStart, sevenDaysAgo };
}

export function formatUptime(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const parts: string[] = [];
    if (days) parts.push(`${days} 天`);
    if (hours) parts.push(`${hours} 小時`);
    if (mins) parts.push(`${mins} 分`);
    if (!parts.length) parts.push(`${secs} 秒`);
    return parts.join(' ');
}
