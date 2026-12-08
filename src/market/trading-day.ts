import { localDate, shiftDate } from "../watch/time.js";

/** A 股交易日按上海时区的周一至周五计算，不含交易所休市日历。 */
export const A_SHARE_TIME_ZONE = "Asia/Shanghai";

export function weekday(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  if (!year || !month || !date) return 0;
  return new Date(Date.UTC(year, month - 1, date)).getUTCDay();
}

export function previousTradingDay(day: string): string {
  let cursor = shiftDate(day, -1);
  while (weekday(cursor) === 0 || weekday(cursor) === 6) cursor = shiftDate(cursor, -1);
  return cursor;
}

/** 主力净流入只在测得当日，或相对现在的上一交易日，继续展示。 */
export function isCurrentOrPreviousTradingDay(
  measuredAt: string,
  now: Date,
  timeZone = A_SHARE_TIME_ZONE,
): boolean {
  const measured = localDate(new Date(measuredAt), timeZone);
  const today = localDate(now, timeZone);
  return measured === today || measured === previousTradingDay(today);
}
